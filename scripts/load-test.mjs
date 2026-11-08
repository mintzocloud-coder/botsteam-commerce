// Wave 0066 load test — plain Node harness, no new dependency.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node scripts/load-test.mjs [seconds] [concurrency]
//
// Named profile (the default, recorded in
// docs/commerce/PERFORMANCE_SECURITY_REPORT.md):
//   LOAD-50x300 — 50 concurrent virtual users, 300 s, mixed
//   traffic against the LOCAL stack only: 50% browse (home /
//   shop / PDP), 30% search, 20% full guest checkout (add to
//   cart -> start checkout -> place order, test PSP math only —
//   no payment is taken; the place step is the priced checkout
//   path). Each virtual user keeps its own cookie jar, exactly
//   like a real guest.
//
// Reports p50/p95/p99 latency, error rate and throughput, and
// writes the machine-readable result to
// tests/e2e/load-report.json. Never run against staging: the
// numbers would measure the staging host, not this build.
import { writeFileSync } from "node:fs";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "../apps/storefront/src/server.mjs";
import { createApiServer } from "../apps/api/src/server.mjs";
import { setupTestDb, teardownTestDb, asOrg } from "../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../apps/api/src/auth.mjs";

export const LOAD_PROFILE = {
  name: "LOAD-50x300",
  concurrency: 50,
  durationSeconds: 300,
  mix: { browse: 0.5, search: 0.3, checkout: 0.2 },
  basis: "local stack only (API + storefront on 127.0.0.1, disposable test DB)",
};

const HOST = "load-test.example.test";
const DETAILS = {
  name: "Asha Patel",
  email: "asha@example.in",
  phone: "9876543210",
  line1: "12 MG Road",
  line2: "",
  city: "Surat",
  state: "Gujarat",
  postal_code: "395001",
  country: "IN",
};

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  const durationSeconds = Number(process.argv[2] ?? LOAD_PROFILE.durationSeconds);
  const concurrency = Number(process.argv[3] ?? LOAD_PROFILE.concurrency);
  const profile = { ...LOAD_PROFILE, durationSeconds, concurrency };
  const ctx = await setupTestDb();
  const api = createApiServer(ctx.app);
  await api.listen(0);
  const storefront = createStorefrontServer(ctx.app);
  const sfPort = await storefront.listen(0);
  const orgId = randomUUID();
  let variantId;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "load-test-org", "Load Test Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "load-test-brand", "Load Test Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "load-test-store", "Load Test Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(randomBytes(32).toString("hex"))]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, brand.id, "load-widget", "Load Widget", "A widget for load testing."],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "LOAD-WIDGET-1"],
    );
    variantId = variant.id;
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'IN Tax', 1000, false)", [orgId, store.id]);
  });

  const latencies = [];
  const byAction = {};
  let requests = 0;
  let errors = 0;
  const jars = new Map();

  function request(vu, { method = "GET", path, body }) {
    const jar = jars.get(vu) ?? {};
    jars.set(vu, jar);
    const headers = { host: HOST };
    const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookieHeader) headers.cookie = cookieHeader;
    let payload;
    if (body) {
      payload = new URLSearchParams(body).toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    const started = Date.now();
    return new Promise((resolve) => {
      const req = http.request({ hostname: "127.0.0.1", port: sfPort, path, method, headers }, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          for (const set of res.headers["set-cookie"] ?? []) {
            const [pair] = set.split(";");
            const [k, v] = pair.split("=", 2);
            jar[k] = v;
          }
          resolve({ status: res.statusCode, ms: Date.now() - started, location: res.headers.location });
        });
      });
      req.setTimeout(10000, () => req.destroy(new Error("request timeout (10s)")));
      req.on("error", () => resolve({ status: 0, ms: Date.now() - started, location: null }));
      if (payload) req.write(payload);
      req.end();
    });
  }

  function record(action, { status, ms }) {
    requests += 1;
    latencies.push(ms);
    const bucket = (byAction[action] ??= { requests: 0, errors: 0, latencies: [] });
    bucket.requests += 1;
    bucket.latencies.push(ms);
    if (status === 0 || status >= 500) { errors += 1; bucket.errors += 1; }
  }

  async function browse(vu) {
    const page = ["/", "/shop", "/products/load-widget"][Math.floor(Math.random() * 3)];
    record(`browse:${page}`, await request(vu, { path: page }));
  }

  async function search(vu) {
    record("search", await request(vu, { path: "/search?q=load" }));
  }

  async function checkout(vu) {
    const added = await request(vu, { method: "POST", path: "/cart/add", body: { variant_id: variantId, quantity: 1 } });
    record("checkout:add", added);
    if (added.status !== 303) return;
    const started = await request(vu, { method: "POST", path: "/cart/checkout", body: {} });
    record("checkout:start", started);
    if (started.status !== 303 || !started.location) return;
    const placed = await request(vu, { method: "POST", path: `${started.location}/place`, body: DETAILS });
    record("checkout:place", placed);
  }

  async function worker(vu, deadline) {
    while (Date.now() < deadline) {
      const roll = Math.random();
      try {
        if (roll < profile.mix.browse) await browse(vu);
        else if (roll < profile.mix.browse + profile.mix.search) await search(vu);
        else await checkout(vu);
      } catch (err) {
        errors += 1;
        record("worker-error", { status: 0, ms: 0 });
      }
    }
  }

  console.log(`profile ${profile.name}: ${concurrency} concurrent users, ${durationSeconds}s, mix browse ${profile.mix.browse} / search ${profile.mix.search} / checkout ${profile.mix.checkout}`);
  const deadline = Date.now() + durationSeconds * 1000;
  const startedAt = Date.now();
  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i, deadline)));
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);
  const summary = {
    profile,
    ranAt: new Date().toISOString(),
    elapsedSeconds: Number(elapsedSeconds.toFixed(1)),
    requests,
    errors,
    errorRate: requests === 0 ? null : Number((errors / requests).toFixed(4)),
    throughputRps: Number((requests / elapsedSeconds).toFixed(2)),
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies[latencies.length - 1] ?? null,
    },
    byAction: Object.fromEntries(Object.entries(byAction).map(([action, b]) => {
      b.latencies.sort((x, y) => x - y);
      return [action, {
        requests: b.requests,
        errors: b.errors,
        p50: percentile(b.latencies, 50),
        p95: percentile(b.latencies, 95),
        p99: percentile(b.latencies, 99),
      }];
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
  writeFileSync(new URL("../tests/e2e/load-report.json", import.meta.url), JSON.stringify(summary, null, 2));
  console.log("report written to tests/e2e/load-report.json");
  await storefront.close();
  await api.close();
  await teardownTestDb(ctx);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
