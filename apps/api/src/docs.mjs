// @botsteam-commerce/api — hosted docs (GET /docs).
//
// A human-readable page rendered FROM apps/api/openapi.json — never a
// second hand-written spec. Endpoints, summaries and auth schemes
// come from the spec; the getting-started section and the
// changelog/deprecation notes are page text around it.
//
// The changelog entries are read from docs/commerce/CHANGELOG.md in
// the repo when the file is present; when the API runs from a
// deployment that does not ship the docs tree, the section falls
// back to pointing at the repo file instead of inventing entries.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

function loadSpec() {
  try {
    return JSON.parse(readFileSync(join(here, "..", "openapi.json"), "utf8"));
  } catch {
    return { info: { title: "Commerce API", version: "unknown", description: "" }, paths: {}, components: { securitySchemes: {} } };
  }
}

function loadChangelogEntries(limit = 6) {
  try {
    const text = readFileSync(join(here, "..", "..", "..", "docs", "commerce", "CHANGELOG.md"), "utf8");
    const entries = [];
    for (const line of text.split("\n")) {
      if (line.startsWith("- **")) entries.push(line.slice(2).trim().replaceAll("**", ""));
      if (entries.length >= limit) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderDocsHtml(spec = loadSpec(), changelogEntries = loadChangelogEntries()) {
  const info = spec.info ?? {};
  const schemes = spec.components?.securitySchemes ?? {};
  const paths = spec.paths ?? {};
  const schemeRows = Object.entries(schemes).map(([name, scheme]) => `
      <tr><td><code>${escapeHtml(name)}</code></td><td>${escapeHtml(scheme.type ?? "")}${scheme.scheme ? ` / ${escapeHtml(scheme.scheme)}` : ""}${scheme.bearerFormat ? ` (${escapeHtml(scheme.bearerFormat)})` : ""}</td><td>${escapeHtml(scheme.description ?? "")}</td></tr>`).join("");
  const endpointRows = Object.entries(paths).flatMap(([path, operations]) =>
    Object.entries(operations).map(([method, op]) => {
      const security = (op.security ?? []).map((s) => Object.keys(s).join(", ")).join(" or ") || "—";
      return `<tr><td><code>${escapeHtml(method.toUpperCase())}</code></td><td><code>${escapeHtml(path)}</code></td><td>${escapeHtml(op.summary ?? "")}</td><td>${escapeHtml(security)}</td></tr>`;
    }),
  ).join("");
  const changelogItems = changelogEntries.length > 0
    ? changelogEntries.map((e) => `<li>${escapeHtml(e)}</li>`).join("\n")
    : "<li>Changelog: see <code>docs/commerce/CHANGELOG.md</code> in the repo.</li>";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(info.title ?? "Commerce API")} — API docs</title></head>
<body>
<h1>${escapeHtml(info.title ?? "Commerce API")}</h1>
<p>Version ${escapeHtml(info.version ?? "")}. ${escapeHtml(info.description ?? "")}</p>

<h2>Getting started with API keys</h2>
<ol>
<li>An owner issues a key in admin (API keys). The raw key is shown <strong>once</strong> — store it securely; only its SHA-256 hash is stored and it can never be shown again.</li>
<li>Send it as a Bearer token: <code>Authorization: Bearer sk_...</code></li>
<li>Keys carry scopes such as <code>products.read</code> or the wildcard <code>products.*</code>. A key without the scope for an endpoint gets <code>403 api_key_scope_missing</code>; owners pass every scope check.</li>
<li>Limits: a per-minute limit per key (60/min by default when the key sets none) and a daily plan cap for tenant orgs. Breaches return <code>429</code> with a <code>Retry-After</code> header (<code>api_key_rate_limited</code> / <code>api_key_daily_cap_exceeded</code>).</li>
</ol>

<h2>Authentication</h2>
<table><thead><tr><th>Scheme</th><th>Type</th><th>Description</th></tr></thead><tbody>${schemeRows}</tbody></table>

<h2>Endpoints</h2>
<table><thead><tr><th>Method</th><th>Path</th><th>Summary</th><th>Auth</th></tr></thead><tbody>${endpointRows}</tbody></table>

<h2>Changelog &amp; deprecation notes</h2>
<ul>${changelogItems}</ul>
<p>Deprecation policy: no /v1 endpoint is deprecated in this wave (Wave 0064). Future deprecations will be listed here.</p>
</body>
</html>`;
}
