import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { normalizeHost, resolveStore } from "./resolve.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-01. SKIP loudly when no database is
// configured. Test files run serially (root test script:
// --test-concurrency=1) because every file resets the same database.

let ctx;
let storefront;
let port;
let storeA;
let storeB;
let orgA;
let orgB;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgA = randomUUID();
  orgB = randomUUID();
  for (const [orgId, slug, isA] of [
    [orgA, "routing-a", true],
    [orgB, "routing-b", false],
  ]) {
    await asOrg(ctx.app, orgId, async (c) => {
      await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
      const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
        orgId,
        `${slug}-brand`,
        `${slug} Brand`,
      ]);
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
        [orgId, brand.id, `${slug}-store`, `${slug} Store`],
      );
      if (isA) {
        storeA = store.id;
        await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
          store.id,
          "shop-a.example.test",
        ]);
        await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, false, now())", [
          store.id,
          "*.example.test",
        ]);
        await c.query("INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, false)", [
          store.id,
          "pending-a.other.test",
        ]);
      } else {
        storeB = store.id;
        await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
          store.id,
          "shop-b.example.test",
        ]);
      }
    });
  }
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

/** GET / with an explicit Host header (fetch forbids setting Host). */
function getWithHost(host) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/", method: "GET", headers: { host } },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, traceId: res.headers["x-trace-id"], body: JSON.parse(data) }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("p2-01: host normalization — case, port, trailing dot", { skip: !hasDb && skipReason }, () => {
  assert.equal(normalizeHost("SHOP-A.EXAMPLE.TEST:3101"), "shop-a.example.test");
  assert.equal(normalizeHost("shop-a.example.test."), "shop-a.example.test");
  assert.equal(normalizeHost("  Shop-A.Example.Test  "), "shop-a.example.test");
  assert.equal(normalizeHost(""), "");
  assert.equal(normalizeHost(undefined), "");
});

test("p2-01: exact verified domain resolves to its store", { skip: !hasDb && skipReason }, async () => {
  const res = await getWithHost("shop-a.example.test");
  assert.equal(res.status, 200);
  assert.equal(res.body.store_id, storeA);
  assert.equal(res.body.org_id, orgA);
  assert.equal(res.body.hostname, "shop-a.example.test");
  assert.equal(res.body.is_primary, true);
  assert.match(res.traceId, /^[0-9a-f-]{36}$/i, "a trace id is echoed");
});

test("p2-01: case, port and trailing dot are the same host", { skip: !hasDb && skipReason }, async () => {
  for (const host of ["SHOP-A.EXAMPLE.TEST", "shop-a.example.test:3101", "shop-a.example.test."]) {
    const res = await getWithHost(host);
    assert.equal(res.status, 200, host);
    assert.equal(res.body.store_id, storeA, host);
  }
});

test("p2-01: single-level wildcard matches; two levels and the bare base do not", { skip: !hasDb && skipReason }, async () => {
  const hit = await getWithHost("anything.example.test");
  assert.equal(hit.status, 200);
  assert.equal(hit.body.store_id, storeA);
  assert.equal(hit.body.hostname, "*.example.test");
  for (const host of ["a.b.example.test", "example.test"]) {
    const res = await getWithHost(host);
    assert.equal(res.status, 404, host);
    assert.equal(res.body.error.code, "store_not_found", host);
  }
});

test("p2-01: unverified and unknown hosts get no store — never a default", { skip: !hasDb && skipReason }, async () => {
  for (const host of ["pending-a.other.test", "nope.other.test", "www.shop-a.example.test"]) {
    const res = await getWithHost(host);
    assert.equal(res.status, 404, host);
    assert.equal(res.body.error.code, "store_not_found", host);
  }
});

test("p2-01: the other org's store resolves to the other org", { skip: !hasDb && skipReason }, async () => {
  const res = await getWithHost("shop-b.example.test");
  assert.equal(res.status, 200);
  assert.equal(res.body.store_id, storeB);
  assert.equal(res.body.org_id, orgB);
});

test("p2-01: resolveStore returns null without a host; the trigger pins org_id", { skip: !hasDb && skipReason }, async () => {
  assert.equal(await resolveStore(ctx.app, ""), null);
  assert.equal(await resolveStore(ctx.app, "nope.other.test"), null);
  const pinned = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT org_id FROM domains WHERE hostname = $1", ["shop-a.example.test"]);
    return rows[0].org_id;
  });
  assert.equal(pinned, orgA, "the trigger pinned org_id from the store");
  // A domain for another org's store cannot be created from this org's context.
  await asOrg(ctx.app, orgA, async (c) => {
    await assert.rejects(
      c.query("INSERT INTO domains (store_id, hostname) VALUES ($1, $2)", [storeB, "sneaky.example.test"]),
      /domain store must exist/,
    );
  });
});
