// @botsteam-commerce/storefront — the storefront server.
//
// P2-01 scope is ROUTING ONLY: resolve the store from the Host
// header and prove the dispatch. The response is a JSON stub
// naming the resolved store — HTML rendering lands in P2-03.
// A host no store serves gets a 404, never a default store.
import http from "node:http";
import { coerceTraceId } from "@botsteam-commerce/commerce-core";
import { resolveStore } from "./resolve.mjs";

export function createStorefrontServer(pool) {
  const server = http.createServer(async (req, res) => {
    const traceId = coerceTraceId(req.headers["x-trace-id"]);
    try {
      const store = await resolveStore(pool, req.headers.host ?? "");
      const body = store
        ? { store_id: store.storeId, org_id: store.orgId, hostname: store.hostname, is_primary: store.isPrimary }
        : { error: { code: "store_not_found", message: "no store serves this host" } };
      const payload = JSON.stringify(body);
      res.writeHead(store ? 200 : 404, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-trace-id": traceId,
      });
      res.end(payload);
    } catch (err) {
      console.error(err);
      const payload = JSON.stringify({ error: { code: "internal_error", message: "unexpected error" } });
      res.writeHead(500, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-trace-id": traceId,
      });
      res.end(payload);
    }
  });
  return {
    server,
    listen: (port) =>
      new Promise((resolveListen) => server.listen(port, () => resolveListen(server.address().port))),
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}
