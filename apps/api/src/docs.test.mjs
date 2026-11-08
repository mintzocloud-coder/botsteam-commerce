// @botsteam-commerce/api — hosted docs (GET /docs) tests.
//
// DB-free: the docs page renders from apps/api/openapi.json on disk
// and never touches the database.
import test from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "./server.mjs";

let api;
let base;
test.before(async () => {
  api = createApiServer({});
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;
});
test.after(async () => { await api.close(); });

test("GET /docs renders from openapi.json: ApiKeyAuth, getting started, no deprecations", async () => {
  const res = await fetch(`${base}/docs`);
  assert.equal(res.status, 200, "the docs page is 200");
  assert.match(res.headers.get("content-type") ?? "", /text\/html/, "the docs page is HTML");
  const html = await res.text();
  assert.ok(html.includes("ApiKeyAuth"), "the ApiKeyAuth scheme appears");
  assert.ok(html.includes("BearerAuth"), "the BearerAuth scheme appears");
  assert.ok(html.includes("sk_"), "the getting-started section shows the sk_... token form");
  assert.ok(html.includes("Getting started"), "the getting-started section is present");
  assert.ok(html.includes("products.read"), "the getting-started section names a scope");
  assert.ok(html.includes("/v1/stores/{storeId}/products"), "an endpoint from openapi.json is listed");
  assert.ok(html.includes("no /v1 endpoint is deprecated"), "the deprecation note states no /v1 endpoint is deprecated in this wave");
  assert.ok(html.includes("429"), "the rate-limit behaviour is documented");
});
