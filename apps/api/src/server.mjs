// @botsteam-commerce/api — HTTP server (Node's built-in http).
import http from "node:http";
import { handleRequest } from "./router.mjs";

/** Create (but do not start) the API server for the given pool. */
export function createApiServer(pool) {
  const server = http.createServer((req, res) => {
    handleRequest(pool, req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal_error", message: "internal error" } }));
      }
    });
  });
  return {
    server,
    /** Start listening. port 0 picks an ephemeral port (used by tests). */
    listen(port) {
      return new Promise((resolve) => {
        server.listen(port, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
