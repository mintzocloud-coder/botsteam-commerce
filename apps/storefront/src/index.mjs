// @botsteam-commerce/storefront — entry point.
// DATABASE_URL is required (see packages/config). PORT defaults to 3101.
import { loadConfig } from "@botsteam-commerce/config";
import { createPool, checkDb } from "@botsteam-commerce/db";
import { createStorefrontServer } from "./server.mjs";

const config = loadConfig(process.env);
const pool = createPool(config.DATABASE_URL);
const db = await checkDb(pool);
if (db !== "ok") {
  console.error("database is not reachable");
  process.exit(1);
}
const { listen } = createStorefrontServer(pool);
const port = await listen(Number(process.env.PORT ?? 3101));
console.log(`storefront listening on :${port}`);
