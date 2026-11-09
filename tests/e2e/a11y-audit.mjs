// Wave 0066 accessibility audit runner (NOT a test file — run it
// by hand, once per audit, against the LOCAL stack only).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node tests/e2e/a11y-audit.mjs
//
// Boots the API + storefront against the disposable test DB,
// seeds one store + product, drives axe-core (wcag2a + wcag2aa)
// through Playwright Chromium over home, PDP, cart, checkout,
// account, search and the admin blog editor (/admin/posts/new,
// Wave 0067 — A11Y-2: the admin surface is now in scope), runs
// the manual checklist (keyboard traversal, focus order, alt-text
// quality), records every violation as a reliability_a11y_findings
// row via recordA11yFinding, and writes the machine-readable
// report to tests/e2e/a11y-report.json (the human-readable
// evidence lives in docs/commerce/ACCESSIBILITY_AUDIT.md).
//
// Never run against staging: the staging bare host has no store
// mapped, so a staging audit would measure the wrong thing.
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { createStorefrontServer } from "../../apps/storefront/src/server.mjs";
import { createApiServer } from "../../apps/api/src/server.mjs";
import { setupTestDb, teardownTestDb, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { recordA11yFinding, listA11yFindings } from "../../packages/commerce-core/src/reliability-a11y.mjs";
import { sha256Hex } from "../../apps/api/src/auth.mjs";

const AXE_SOURCE = readFileSync(new URL("../../node_modules/axe-core/axe.min.js", import.meta.url), "utf-8");
const HOST = "a11y-audit.localhost";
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

let ctx;
let storefront;
let api;
let sfPort;
let orgId;
let storeId;
let ownerToken;
const jars = {};

function request({ method = "GET", path, body }) {
  const cookies = { ...(jars[HOST] ?? {}) };
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: sfPort, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jars[HOST] = jars[HOST] ?? {};
          jars[HOST][k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  await api.listen(0);
  storefront = createStorefrontServer(ctx.app);
  sfPort = await storefront.listen(0);
  orgId = randomUUID();
  let variantId;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "a11y-audit-org", "A11y Audit Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "a11y-audit-brand", "A11y Audit Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "a11y-audit-store", "A11y Audit Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    // Keep the raw owner token: the audit visits the admin blog
    // editor (/admin/posts/new) as this owner, so the browser
    // needs the owner_token cookie, not just the hash.
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, brand.id, "a11y-widget", "A11y Widget", "An honestly made audit widget."],
    );
    await c.query(
      "INSERT INTO product_media (org_id, product_id, source_url, alt_text, media_type, is_primary, position) VALUES ($1, $2, $3, $4, 'image', true, 0)",
      [orgId, product.id, "https://example.test/a11y-widget.jpg", "A11y Widget — blue ceramic mug"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "A11Y-WIDGET-1"],
    );
    variantId = variant.id;
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'IN Tax', 1000, false)", [orgId, store.id]);
  });

  // Guest cart + checkout over HTTP, so the browser audit can
  // visit a real checkout page (and a real account page).
  const added = await request({ method: "POST", path: "/cart/add", body: { variant_id: variantId, quantity: 1 } });
  if (added.status !== 303) throw new Error(`cart/add failed: ${added.status}`);
  const started = await request({ method: "POST", path: "/cart/checkout", body: {} });
  if (started.status !== 303) throw new Error(`cart/checkout failed: ${started.status}`);
  const checkoutPath = started.location;
  // Place the order too, so the jar gains a customer session and
  // the audit visits the signed-in account page (not the
  // sign-in page).
  const placed = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  if (placed.status !== 303) throw new Error(`place failed: ${placed.status}`);

  const browser = await chromium.launch({
    headless: true,
    // --no-proxy-server: the sandbox sets a CONNECT proxy for
    // external hosts; *.localhost bypasses proxies anyway, but
    // the flag keeps the launch hermetic.
    args: ["--no-proxy-server"],
  });
  const context = await browser.newContext();
  for (const [name, value] of Object.entries(jars[HOST] ?? {})) {
    await context.addCookies([{ name, value, domain: HOST, path: "/" }]);
  }
  // The admin page needs the owner session (the guest jars above
  // carry only the cart/customer cookies).
  await context.addCookies([{ name: "owner_token", value: ownerToken, domain: HOST, path: "/" }]);
  const page = await context.newPage();
  const base = `http://${HOST}:${sfPort}`;
  const pages = [
    { name: "home", path: "/" },
    { name: "pdp", path: "/products/a11y-widget" },
    { name: "cart", path: "/cart" },
    { name: "checkout", path: checkoutPath },
    { name: "account", path: "/account" },
    { name: "search", path: "/search?q=a11y" },
    // Wave 0067 (Builder D): the admin surface is in scope now —
    // A11Y-2 was the unassociated Body label on this page.
    { name: "admin-posts-new", path: "/admin/posts/new" },
    // Wave 0070: admin dashboard redesign — the overview (stat cards,
    // grouped sidebar) and a list page are now in scope.
    { name: "admin-overview", path: "/admin" },
    { name: "admin-stores", path: "/admin/stores" },
  ];
  const report = { auditedAt: new Date().toISOString(), tool: "axe-core + Playwright Chromium (headless)", basis: "local stack only", pages: {}, manual: {} };
  for (const p of pages) {
    // Real navigation: the *.localhost hostname resolves to
    // 127.0.0.1 in Chromium, so the storefront routes by Host
    // exactly as in production.
    const res = await page.goto(`${base}${p.path}`, { waitUntil: "networkidle" });
    if (res.status() !== 200) throw new Error(`${p.name} served ${res.status()}`);
    await page.addScriptTag({ content: AXE_SOURCE });
    const results = await page.evaluate(() =>
      window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } }),
    );
    report.pages[p.name] = {
      path: p.path,
      violations: results.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        tags: v.tags,
        help: v.help,
        description: v.description,
        nodes: v.nodes.length,
        targets: v.nodes.slice(0, 3).map((n) => n.target.join(" ")),
        html: v.nodes.slice(0, 3).map((n) => n.html),
      })),
      passes: results.passes.length,
      incomplete: results.incomplete.map((i) => i.id),
    };
    console.log(`${p.name}: ${results.violations.length} violations, ${results.passes.length} passing rules`);
    for (const v of results.violations) console.log(`  ${v.impact ?? "?"} ${v.id} (${v.nodes.length} nodes) — ${v.help}`);
  }

  // Manual checklist (what automation cannot check): real Tab
  // presses through the home page, recording the focused element
  // at each stop — focus order, visible focus, and whether the
  // skip link is first. Plus alt-text quality on the real
  // rendered images (axe only checks alt presence, not whether
  // the text means anything).
  await page.goto(`${base}/`, { waitUntil: "networkidle" });
  const tabOrder = [];
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("Tab");
    tabOrder.push(await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return "(body — focus lost)";
      const style = getComputedStyle(el);
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.getAttribute("aria-label") ? `[aria-label]` : ""} "${(el.textContent ?? "").trim().slice(0, 30)}" outline=${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`;
    }));
  }
  const manualHome = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")].map((img) => ({ src: img.getAttribute("src"), alt: img.getAttribute("alt") }));
    const skip = document.querySelector("a.skip-link");
    const main = document.querySelector("#main, main");
    return { imgs, hasSkipLink: Boolean(skip), skipTarget: skip?.getAttribute("href"), hasMain: Boolean(main) };
  });
  manualHome.tabOrder = tabOrder;
  report.manual.home = manualHome;
  console.log(`manual home: skip link: ${manualHome.hasSkipLink} -> ${manualHome.skipTarget}, main landmark: ${manualHome.hasMain}`);
  console.log(`manual home tab order (first 15 stops):\n${tabOrder.map((t, i) => `  ${i + 1}. ${t}`).join("\n")}`);
  console.log(`manual home images: ${JSON.stringify(manualHome.imgs)}`);

  // Record every violation as a finding row.
  let recorded = 0;
  await asOrg(ctx.app, orgId, async (c) => {
    for (const [pageName, result] of Object.entries(report.pages)) {
      for (const v of result.violations) {
        const wcag = v.tags.find((t) => t.startsWith("wcag")) ?? v.id;
        await recordA11yFinding(c, orgId, {
          storeId,
          page: result.path,
          rule: `wcag:${wcag}`,
          severity: v.impact ?? "moderate",
          detail: {
            axe_rule: v.id,
            help: v.help,
            description: v.description,
            nodes: v.nodes,
            targets: v.targets,
            html: v.html,
            source: "axe-core via Playwright, local stack",
            audited_at: report.auditedAt,
          },
        });
        recorded += 1;
      }
    }
    const stored = await listA11yFindings(c, orgId);
    console.log(`recorded ${recorded} findings; ${stored.length} findings in the register for this org`);
  });
  writeFileSync(new URL("./a11y-report.json", import.meta.url), JSON.stringify(report, null, 2));
  console.log("report written to tests/e2e/a11y-report.json");
  await browser.close();
  await storefront.close();
  await api.close();
  await teardownTestDb(ctx);
}

main().catch(async (err) => {
  console.error(err);
  if (storefront) await storefront.close().catch(() => {});
  if (api) await api.close().catch(() => {});
  if (ctx) await teardownTestDb(ctx).catch(() => {});
  process.exit(1);
});
