// @botsteam-commerce/api — server entry point.
//   PORT=3100 DATABASE_URL=... node src/index.mjs
// Money defaults to OFF (loadConfig is fail-closed); the API serves
// no storefront yet — it is the contract the storefront, the owner
// dashboard, and the AI CEO will call.
import { loadConfig } from "@botsteam-commerce/config";
import { createPool, checkDb } from "@botsteam-commerce/db";
import { createApiServer } from "./server.mjs";

const config = loadConfig(process.env);
const pool = createPool(config.DATABASE_URL);
await checkDb(pool);
const { server } = createApiServer(pool);
const port = Number(process.env.PORT ?? 3100);
server.listen(port, () => {
  console.log(`commerce api listening on :${port}`);
});
