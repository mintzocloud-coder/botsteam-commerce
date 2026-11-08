// Wave 0067 (FINAL, Builder D) Playwright keyboard /
// screen-reader journey + hreflang + A11Y-2 admin check —
// §63#12's browser half (the unit half lives in
// acceptance-63.test.mjs: acceptance-63-12).
//
//   TEST_DATABASE_URL=<redacted>
//
// What it proves, in a real headless Chromium against the LOCAL
// stack only:
// - Tab traversal: the skip link is the first focus stop, focus
//   never falls through to <body>, landmarks (main) exist.
// - Every rendered image carries an alt attribute (presence;
//   the audit script checks alt-text quality).
// - hreflang tags are present in the DOM: with one locale, a
//   single self-referencing x-default; with Hindi enabled, en +
//   hi + x-default, built from the real store_locales rows.
// - A11Y-2: on the admin blog editor (/admin/posts/new, owner
//   session) the Body label's for/id association holds and
//   clicking the label focuses the textarea.
// - The PDP's "Add to cart" button is reachable by keyboard.
//
// The spec skips when no Chromium binary is installed (CI
// check-test job) — see the hasBrowser guard in helpers.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { hasDb, skipReason, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { bootE2E, hasBrowser, BROWSER_SKIP_REASON } from "./helpers.mjs";
import { enableLocale, setDefaultLocale } from "../../apps/storefront/src/translations.mjs";

let e2e;

test.before(async () => {
  if (!hasDb) return;
  if (!hasBrowser) return; // no browser installed — tests below skip (see helpers.mjs)
  e2e = await bootE2E({ host: "s67-a11y.localhost", slug: "s67-a11y" });
});

test.after(async () => {
  if (e2e) await e2e.close();
});

async function tabStops(page, count) {
  const stops = [];
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return "(body — focus lost)";
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" && el.className.includes("skip-link") ? ".skip-link" : ""} "${(el.textContent ?? "").trim().slice(0, 30)}"`;
    }));
  }
  return stops;
}

test("s67 a11y journey: skip link first, focus never lost, landmarks + alt text on home", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/`, { waitUntil: "networkidle" });
  const landmarks = await page.evaluate(() => ({
    hasMain: Boolean(document.querySelector("main, #main")),
    hasSkipLink: Boolean(document.querySelector("a.skip-link")),
    skipTarget: document.querySelector("a.skip-link")?.getAttribute("href"),
    imgsWithoutAlt: [...document.querySelectorAll("img")].filter((img) => !img.hasAttribute("alt")).length,
    imgCount: document.querySelectorAll("img").length,
  }));
  assert.ok(landmarks.hasMain, "a main landmark exists");
  assert.ok(landmarks.hasSkipLink, "a skip link exists");
  assert.equal(landmarks.skipTarget, "#main", "the skip link targets the main landmark");
  assert.equal(landmarks.imgsWithoutAlt, 0, `${landmarks.imgsWithoutAlt} of ${landmarks.imgCount} images lack alt text`);
  const stops = await tabStops(page, 10);
  console.log(`home tab order (first 10 stops):\n${stops.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`);
  assert.ok(stops[0].includes("skip-link"), `first Tab stop is the skip link, got: ${stops[0]}`);
  assert.ok(!stops.some((s) => s === "(body — focus lost)"), "focus never falls through to <body>");
  await page.close();
});

test("s67 a11y journey: hreflang tags in the DOM — one locale (x-default) then Hindi enabled", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/`, { waitUntil: "networkidle" });
  // The canonical is built from the store's primary domain
  // (https, no port) — read it from the page, don't assume the
  // local-stack origin.
  const canonical = await page.evaluate(() => document.querySelector('link[rel="canonical"]')?.getAttribute("href"));
  assert.ok(canonical, "the home page carries a canonical link");
  const single = await page.evaluate(() => [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((l) => ({ hreflang: l.getAttribute("hreflang"), href: l.getAttribute("href") })));
  assert.deepEqual(single, [{ hreflang: "x-default", href: canonical }], "one locale emits exactly one self-referencing x-default tag");
  // Enable English (as the default) + Hindi for the store, then
  // re-check: en + hi + x-default. enableLocale alone inserts
  // is_default=false, so the default must be set explicitly.
  // The re-check runs in a FRESH browser context: the home page
  // is served `public, max-age=60`, so the first context's cache
  // would return the pre-Hindi HTML for 60s.
  await asOrg(e2e.ctx.app, e2e.orgId, async (c) => {
    const en = await enableLocale(c, e2e.orgId, e2e.storeId, "en");
    await setDefaultLocale(c, e2e.storeId, en.id);
    await enableLocale(c, e2e.orgId, e2e.storeId, "hi");
  });
  await page.close();
  const fresh = await e2e.browser.newContext();
  const page2 = await fresh.newPage();
  await page2.goto(`${e2e.baseUrl}/`, { waitUntil: "networkidle" });
  const multi = await page2.evaluate(() => [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((l) => ({ hreflang: l.getAttribute("hreflang"), href: l.getAttribute("href") })));
  const byLang = Object.fromEntries(multi.map((t) => [t.hreflang, t.href]));
  assert.equal(byLang.en, canonical, "the default locale points at the canonical URL");
  assert.equal(byLang.hi, `${canonical}?lang=hi`, "Hindi points at the ?lang=hi URL");
  assert.equal(byLang["x-default"], canonical, "x-default points at the canonical URL");
  assert.equal(multi.length, 3, "no locale the store does not have is emitted");
  // The PDP carries the same tags.
  await page2.goto(`${e2e.baseUrl}/products/s67-a11y-widget`, { waitUntil: "networkidle" });
  const pdp = await page2.evaluate(() => [...document.querySelectorAll('link[rel="alternate"][hreflang]')].map((l) => l.getAttribute("hreflang")).sort());
  assert.deepEqual(pdp, ["en", "hi", "x-default"]);
  await page2.close();
  await fresh.close();
});

test("s67 a11y journey: PDP add-to-cart is keyboard-reachable; A11Y-2 admin blog editor label focuses its textarea", { skip: !hasDb ? skipReason : (!hasBrowser && BROWSER_SKIP_REASON) }, async () => {
  const page = await e2e.browser.newPage();
  await page.goto(`${e2e.baseUrl}/products/s67-a11y-widget`, { waitUntil: "networkidle" });
  const addToCart = page.locator("button:has-text('Add to cart')").first();
  assert.ok((await addToCart.count()) > 0, "the PDP has an Add to cart button");
  await addToCart.focus();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Add to cart", "the button takes keyboard focus");
  // Admin: the owner session cookie lets the browser reach /admin.
  const context = page.context();
  await context.addCookies([{ name: "owner_token", value: e2e.ownerToken, domain: e2e.host, path: "/" }]);
  await page.goto(`${e2e.baseUrl}/admin/posts/new`, { waitUntil: "networkidle" });
  const labelCheck = await page.evaluate(() => {
    const label = document.querySelector('label[for="post-body"]');
    const textarea = document.getElementById("post-body");
    return { hasLabel: Boolean(label), labelText: label?.textContent?.trim(), hasTextarea: Boolean(textarea), textareaName: textarea?.getAttribute("name") };
  });
  assert.ok(labelCheck.hasLabel, "the Body label carries for=\"post-body\"");
  assert.equal(labelCheck.labelText, "Body");
  assert.ok(labelCheck.hasTextarea, "the body textarea carries id=\"post-body\"");
  assert.equal(labelCheck.textareaName, "body");
  // Clicking the label must move focus into the textarea (the
  // association is real, not just markup).
  await page.click('label[for="post-body"]');
  assert.equal(await page.evaluate(() => document.activeElement?.id), "post-body", "clicking the label focuses the textarea");
  await page.close();
});
