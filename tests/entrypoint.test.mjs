// Entry-point regression test (P8-01): the storefront and API
// entry points must actually start and answer /healthz (storefront)
// and /health (API). The staging deploy caught that the storefront
// entry compared checkDb's object result to the string "ok" and
// exited at every startup — the suite never ran the entry point,
// only createStorefrontServer. This test spawns both processes
// for real, against the test database, and kills them after.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { hasDb, skipReason } from "../packages/commerce-core/src/db-setup.mjs";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const root = new URL("..", import.meta.url).pathname;

function start(entry, port) {
  const child = spawn("node", [entry], {
    cwd: root,
    env: { ...process.env, DATABASE_URL, PORT: String(port), CSRF_SECRET: "test-csrf-secret" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}

async function waitFor(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`never became healthy: ${url}`);
}

test("entry points: storefront starts and /healthz is 200; api starts and /health is 200", { skip: !hasDb && skipReason }, async (t) => {
  const storefront = start("apps/storefront/src/index.mjs", 3199);
  const api = start("apps/api/src/index.mjs", 3198);
  t.after(() => {
    storefront.kill();
    api.kill();
  });
  const healthz = await waitFor("http://127.0.0.1:3199/healthz");
  assert.equal(healthz.status, 200);
  assert.match(await healthz.text(), /"ok":true/);
  const health = await waitFor("http://127.0.0.1:3198/health");
  assert.equal(health.status, 200);
});
