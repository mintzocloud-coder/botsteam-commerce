// @botsteam-commerce/commerce-core — Wave 0063 visual search (Blueprint §45/§50).
//
// METHOD (honest scope, stated everywhere this engine is surfaced):
// classical color-histogram + perceptual-hash matching; no ML model.
// No CLIP, no embeddings, no external image-search API. Scores are
// similarity estimates from two classical signatures, never a
// model confidence, and are always shown labelled as such.
//
// PRIVACY (migration 0063): NO customer PII is recorded and NO
// uploaded image is stored — only the derived signature (the
// quantised color histogram and the average-hash hex) and the ranked
// matches go into visual_search_queries. Candidate media files are
// never fetched at import; a candidate signature is computed LAZILY
// by fetching its product_media URL at query time (SSRF-guarded by
// validateImageUrl, same rule as the spreadsheet import), and the
// computed signature is cached in-process memory only — never
// persisted, and pixels are never persisted anywhere.
//
// FORMAT: PNG only. Pixels are decoded with node:zlib inflate +
// scanline unfilter (8-bit, non-interlaced). JPEG and anything else
// are refused with `visual_search_unsupported_format` — never
// guessed, never silently downscaled from garbage. Images over the
// size caps are refused with `visual_search_too_large`.
//
// Module functions NEVER BEGIN/COMMIT (caller's transaction);
// analytics recording goes through recordEventSafe, which uses a
// SAVEPOINT so a recording failure never aborts the query row.

import { inflateSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateImageUrl } from "./imports.mjs";
import { recordEventSafe } from "./funnel.mjs";

export const VISUAL_SEARCH_METHOD = "color_histogram+ahash";

// Combined score = VISUAL_SEARCH_WEIGHTS.histogram * histogram
// intersection + VISUAL_SEARCH_WEIGHTS.ahash * aHash similarity.
// Histogram carries more weight: colour is the stronger signal for
// product photos, while aHash (8x8 luminance layout) only captures
// coarse shape — and it degenerates on uniform images (a solid
// colour hashes to all-zero bits whatever the colour, so two solid
// colours of different hues still score 0.4 on aHash alone).
export const VISUAL_SEARCH_WEIGHTS = { histogram: 0.6, ahash: 0.4 };

// Caps: 10 MB of bytes, 4000 px per side. A 4000x4000 RGBA decode
// is ~64 MB of pixels — the largest image the engine will hold.
export const VISUAL_SEARCH_MAX_BYTES = 10 * 1024 * 1024;
export const VISUAL_SEARCH_MAX_DIMENSION = 4000;
export const VISUAL_SEARCH_FETCH_TIMEOUT_MS = 5000;
export const VISUAL_SEARCH_AHASH_SIZE = 8;
// 4 buckets per channel (64 buckets total): coarse enough that a
// photo re-encoded at a different quality still lands nearby.
export const VISUAL_SEARCH_HISTOGRAM_BUCKETS_PER_CHANNEL = 4;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function visualSearchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const searchOptionsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(10),
  fetchImage: z.function().optional(),
  timeoutMs: z.number().int().min(100).max(30000).default(VISUAL_SEARCH_FETCH_TIMEOUT_MS),
});

/** Default candidate fetcher: SSRF-guarded, timed out, size-capped. */
export async function fetchCandidateImage(url, { timeoutMs = VISUAL_SEARCH_FETCH_TIMEOUT_MS } = {}) {
  validateImageUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw visualSearchError("visual_search_fetch_failed", `candidate media fetch failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > VISUAL_SEARCH_MAX_BYTES) {
      throw visualSearchError("visual_search_too_large", "candidate image exceeds the 10 MB cap");
    }
    return buf;
  } catch (err) {
    if (err?.name === "AbortError") throw visualSearchError("visual_search_fetch_failed", "candidate media fetch timed out");
    if (err?.code?.startsWith("visual_search_")) throw err;
    throw visualSearchError("visual_search_fetch_failed", `candidate media fetch failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// In-process signature cache, keyed by media URL. Memory only:
// signatures are small (64 histogram buckets + 16 hex chars) and
// are never persisted — the schema is fixed and adds no table for
// them, so a restart simply recomputes them lazily.
const signatureCache = new Map();
export function clearVisualSearchCache() {
  signatureCache.clear();
}
export function visualSearchCacheSize() {
  return signatureCache.size;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a PNG buffer to 8-bit RGBA pixels. Supports colour types
// 0 (grayscale), 2 (RGB), 3 (palette), 4 (grayscale+alpha),
// 6 (RGBA), bit depth 8, non-interlaced only. Anything else is a
// named refusal, never a guess.
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw visualSearchError("visual_search_invalid_image", "expected an image Buffer");
  }
  if (buffer.length > VISUAL_SEARCH_MAX_BYTES) {
    throw visualSearchError("visual_search_too_large", `image exceeds the ${VISUAL_SEARCH_MAX_BYTES / 1024 / 1024} MB cap`);
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    throw visualSearchError("visual_search_unsupported_format", "JPEG is not supported — upload a PNG");
  }
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw visualSearchError("visual_search_unsupported_format", "only PNG images are supported (not a PNG file)");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let palette = null;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw visualSearchError("visual_search_invalid_image", "truncated PNG chunk");
    }
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width === 0 || height === 0) {
    throw visualSearchError("visual_search_invalid_image", "PNG has no IHDR chunk");
  }
  if (width > VISUAL_SEARCH_MAX_DIMENSION || height > VISUAL_SEARCH_MAX_DIMENSION) {
    throw visualSearchError("visual_search_too_large", `image is ${width}x${height}px — max ${VISUAL_SEARCH_MAX_DIMENSION}px per side`);
  }
  if (bitDepth !== 8) {
    throw visualSearchError("visual_search_unsupported_format", `only 8-bit PNGs are supported (got ${bitDepth}-bit)`);
  }
  if (interlace !== 0) {
    throw visualSearchError("visual_search_unsupported_format", "interlaced PNGs are not supported — upload a non-interlaced PNG");
  }
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) {
    throw visualSearchError("visual_search_unsupported_format", `unsupported PNG colour type ${colorType}`);
  }
  if (colorType === 3 && !palette) {
    throw visualSearchError("visual_search_invalid_image", "palette PNG has no PLTE chunk");
  }
  if (idat.length === 0) {
    throw visualSearchError("visual_search_invalid_image", "PNG has no IDAT chunk");
  }
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    throw visualSearchError("visual_search_invalid_image", "PNG pixel data could not be inflated");
  }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) {
    throw visualSearchError("visual_search_invalid_image", "PNG pixel data is shorter than its dimensions require");
  }
  // Unfilter scanlines (filters 0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth).
  const pixels = Buffer.alloc(width * height * channels);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    if (filter > 4) {
      throw visualSearchError("visual_search_invalid_image", `unknown PNG filter ${filter} on scanline ${y}`);
    }
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[x] = v;
    }
    prev = Buffer.from(out);
  }
  // Normalise to RGBA.
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const d = i * 4;
    if (colorType === 0) {
      data[d] = data[d + 1] = data[d + 2] = pixels[s];
      data[d + 3] = 255;
    } else if (colorType === 2) {
      data[d] = pixels[s];
      data[d + 1] = pixels[s + 1];
      data[d + 2] = pixels[s + 2];
      data[d + 3] = 255;
    } else if (colorType === 3) {
      const p = pixels[s] * 3;
      data[d] = palette[p];
      data[d + 1] = palette[p + 1];
      data[d + 2] = palette[p + 2];
      data[d + 3] = 255;
    } else if (colorType === 4) {
      data[d] = data[d + 1] = data[d + 2] = pixels[s];
      data[d + 3] = pixels[s + 1];
    } else {
      data[d] = pixels[s];
      data[d + 1] = pixels[s + 1];
      data[d + 2] = pixels[s + 2];
      data[d + 3] = pixels[s + 3];
    }
  }
  return { width, height, channels: 4, data };
}

// Quantised RGB histogram: 4 buckets per channel, 64 buckets,
// values normalised to sum to 1. Keys are "r-g-b" bucket indices.
export function computeColorHistogram(rgba, width, height) {
  const buckets = Math.max(1, Math.floor(256 / VISUAL_SEARCH_HISTOGRAM_BUCKETS_PER_CHANNEL));
  const histogram = {};
  const total = width * height;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const key = `${Math.floor(rgba[o] / buckets)}-${Math.floor(rgba[o + 1] / buckets)}-${Math.floor(rgba[o + 2] / buckets)}`;
    histogram[key] = (histogram[key] ?? 0) + 1;
  }
  for (const key of Object.keys(histogram)) histogram[key] = histogram[key] / total;
  return histogram;
}

// Average hash: downscale to 8x8 grayscale by box averaging,
// one bit per cell vs the mean. Returned as 16 lowercase hex chars.
export function computeAhash(rgba, width, height) {
  const n = VISUAL_SEARCH_AHASH_SIZE;
  const cells = new Float64Array(n * n);
  const blockW = width / n;
  const blockH = height / n;
  for (let cy = 0; cy < n; cy++) {
    for (let cx = 0; cx < n; cx++) {
      const x0 = Math.floor(cx * blockW);
      const x1 = Math.max(x0 + 1, Math.floor((cx + 1) * blockW));
      const y0 = Math.floor(cy * blockH);
      const y1 = Math.max(y0 + 1, Math.floor((cy + 1) * blockH));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * width + x) * 4;
          sum += 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
          count++;
        }
      }
      cells[cy * n + cx] = sum / count;
    }
  }
  const mean = cells.reduce((a, b) => a + b, 0) / cells.length;
  let hex = "";
  for (let i = 0; i < 64; i += 4) {
    let nibble = 0;
    for (let b = 0; b < 4; b++) nibble = (nibble << 1) | (cells[i + b] > mean ? 1 : 0);
    hex += nibble.toString(16);
  }
  return hex;
}

// The two classical signatures for an uploaded image buffer.
export function computeImageSignature(buffer) {
  const { width, height, data } = decodePng(buffer);
  return {
    colorHistogram: computeColorHistogram(data, width, height),
    phash: computeAhash(data, width, height),
    width,
    height,
  };
}

export function histogramIntersection(a, b) {
  let sum = 0;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    sum += Math.min(a[key] ?? 0, b[key] ?? 0);
  }
  return Math.min(1, Math.max(0, sum));
}

export function ahashSimilarity(a, b) {
  const x = BigInt(`0x${a}`);
  const y = BigInt(`0x${b}`);
  let v = x ^ y;
  let differing = 0;
  while (v) {
    differing += Number(v & 1n);
    v >>= 1n;
  }
  return 1 - differing / 64;
}

// Combined similarity estimate (0..1) with its breakdown. The
// score is a similarity estimate from classical signatures, not a
// model confidence — callers must label it as such in the UI.
export function scoreSignatures(query, candidate) {
  const histogram = histogramIntersection(query.colorHistogram, candidate.colorHistogram);
  const ahash = ahashSimilarity(query.phash, candidate.phash);
  const score = VISUAL_SEARCH_WEIGHTS.histogram * histogram + VISUAL_SEARCH_WEIGHTS.ahash * ahash;
  return { score, breakdown: { histogram, ahash } };
}

async function signatureForMediaUrl(url, fetchImage, timeoutMs) {
  const cached = signatureCache.get(url);
  if (cached) return cached;
  const buffer = await fetchImage(url, { timeoutMs });
  const signature = computeImageSignature(buffer);
  signatureCache.set(url, signature);
  return signature;
}

/**
 * Search a store's catalogue by image.
 *
 * Candidates are products of the store with image product_media
 * rows. Each candidate's signature is computed lazily by fetching
 * its media URL at query time; a URL that cannot be fetched or
 * decoded skips that product — it is counted in `skipped`, never
 * zero-filled and never given an invented score. `options.fetchImage`
 * injects the fetcher (tests inject a stub; production uses the
 * SSRF-guarded default). The query row (derived signature only,
 * no PII, no uploaded image) and a `visual_search_submitted`
 * analytics event are recorded in the caller's transaction.
 *
 * Returns { queryId, results, skipped, candidates } where results
 * are [{ product_id, score, method, breakdown: { histogram, ahash } }]
 * ranked by score descending. Scores are similarity estimates.
 */
export async function searchByImage(client, orgId, storeId, buffer, options = {}) {
  const { limit, fetchImage, timeoutMs } = searchOptionsSchema.parse(options);
  const query = computeImageSignature(buffer);
  const fetcher = fetchImage ?? fetchCandidateImage;

  const { rows: mediaRows } = await client.query(
    `SELECT m.product_id AS "productId", m.source_url AS "sourceUrl"
       FROM product_media m JOIN products p ON p.id = m.product_id
      WHERE m.org_id = $1 AND p.store_id = $2 AND m.media_type = 'image'
      ORDER BY m.product_id, m.is_primary DESC, m.position ASC`,
    [orgId, storeId],
  );
  const byProduct = new Map();
  for (const row of mediaRows) {
    if (!byProduct.has(row.productId)) byProduct.set(row.productId, []);
    byProduct.get(row.productId).push(row.sourceUrl);
  }

  const results = [];
  let skipped = 0;
  for (const [productId, urls] of byProduct) {
    let signature = null;
    for (const url of urls) {
      try {
        signature = await signatureForMediaUrl(url, fetcher, timeoutMs);
        break;
      } catch {
        // Try the product's next media URL; the product is only
        // skipped once every URL has failed.
        continue;
      }
    }
    if (!signature) {
      skipped++;
      continue;
    }
    const { score, breakdown } = scoreSignatures(query, signature);
    results.push({ product_id: productId, score, method: VISUAL_SEARCH_METHOD, breakdown });
  }
  results.sort((a, b) => b.score - a.score);
  const top = results.slice(0, limit);

  const { rows: [saved] } = await client.query(
    `INSERT INTO visual_search_queries (org_id, store_id, color_histogram, phash, top_matches, result_count)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6) RETURNING id`,
    [orgId, storeId, JSON.stringify(query.colorHistogram), query.phash, JSON.stringify(top), top.length],
  );
  // §39 pattern: an explicit buyer action, recorded best-effort
  // behind a SAVEPOINT so it can never abort the query row.
  await recordEventSafe(client, orgId, {
    type: "visual_search_submitted",
    sourceEventId: `visual_search:${saved.id}`,
    occurredAt: new Date(),
    payload: { queryId: saved.id, resultCount: top.length, skipped, candidates: byProduct.size },
  });
  return { queryId: saved.id, results: top, skipped, candidates: byProduct.size };
}

/** Recent visual-search queries for a store (derived signatures only). */
export async function listVisualSearchQueries(client, orgId, storeId, { limit = 20 } = {}) {
  const n = Math.min(100, Math.max(1, Number(limit) || 20));
  const { rows } = await client.query(
    `SELECT id, org_id AS "orgId", store_id AS "storeId", color_histogram AS "colorHistogram",
            phash, top_matches AS "topMatches", result_count AS "resultCount", created_at AS "createdAt"
       FROM visual_search_queries WHERE org_id = $1 AND store_id = $2
      ORDER BY created_at DESC LIMIT $3`,
    [orgId, storeId, n],
  );
  return rows;
}
