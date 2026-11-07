// Service entrypoint for the container image (P8-01): one image,
// two services. SERVICE=storefront (default) or SERVICE=api.
// Cloud Run sets PORT; the entry points read it. A migrate
// SERVICE value runs the migration runner once and exits —
// used by a Cloud Run Job, not a long-running service.
const service = process.env.SERVICE ?? "storefront";
if (service === "storefront") {
  await import("../apps/storefront/src/index.mjs");
} else if (service === "api") {
  await import("../apps/api/src/index.mjs");
} else if (service === "migrate") {
  await import("./migrate.mjs");
} else {
  console.error(`unknown SERVICE: ${service} (want storefront, api or migrate)`);
  process.exit(1);
}
