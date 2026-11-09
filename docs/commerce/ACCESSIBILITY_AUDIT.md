# Accessibility Audit — Wave 0066

Owner: Builder E (Wave 0066, Reliability + Security + Docs).
Status: complete. Re-audit after the fix is clean: **0 violations on
all 6 audited pages**.

## Verification basis (read this first)

- **Date:** 2026-11-08 (audit runs 12:09–12:10 IST; final re-audit
  12:10:24 IST).
- **Tools:** axe-core **4.14.0**, Playwright **1.65.0**, Chromium
  headless shell 158.0.8127.18 (headless). axe ruleset: tags
  `wcag2a` + `wcag2aa` only — this audit is a WCAG 2.2 AA
  automated check, not a full WCAG audit (see "What automation
  cannot check").
- **Basis: the LOCAL stack only.** The API + storefront were booted
  from this repo against the disposable test database
  (`commerce_test_66e`), one seeded store (`a11y-audit.localhost`),
  one product with a real product-media image and meaningful alt
  text. Staging was NOT audited: the staging bare host has no
  store mapped, so a staging audit would measure the wrong thing.
- **Runner:** `tests/e2e/a11y-audit.mjs` (manual runner, not a
  test file). Machine-readable report:
  `tests/e2e/a11y-report.json` (final run — 0 violations).
- **Scope of pages:** home, PDP, cart, checkout, account, search
  results. The account page was audited signed-in (an order was
  placed first so the jar held a customer session); the PDP was
  audited both as a guest and as a signed-in buyer — the finding
  below only appears in the buyer view, because the review form
  renders only for a customer who bought the product.

## Automated results (axe-core, final re-audit)

| Page | Violations | Passing rules | Incomplete |
| --- | --- | --- | --- |
| Home (`/`) | 0 | 19 | 0 |
| PDP (`/products/a11y-widget`) | 0 | 21 | 0 |
| Cart (`/cart`) | 0 | 17 | 0 |
| Checkout (`/checkout/:id`) | 0 | 19 | 0 |
| Account (`/account`, signed in) | 0 | 20 | 0 |
| Search (`/search?q=a11y`) | 0 | 19 | 0 |

No axe rule was left `incomplete` on any page. The default theme
tokens already pass AA contrast (muted `#6b7280` on white is
4.83:1; accent `#2563eb` on white is 5.17:1; primary `#111827`
on white is 17.74:1 — computed from
`apps/storefront/src/theme.mjs`).

## Wave 0070 re-audit — admin pages (2026-11-09)

The Wave 0070 admin redesign extended the runner
(`tests/e2e/a11y-audit.mjs`) with `/admin` (overview) and
`/admin/stores`; `/admin/posts/new` was already in scope since
Wave 0067. Two runs on the local stack (disposable DB
`commerce_test_a11y`, logs `~/workspace/wave-0070-a11y.log` and
`wave-0070-a11y2.log`; report `tests/e2e/a11y-report.json`):

| Page | Violations (run 1) | Violations (run 2, after fix) | Passing rules |
| --- | --- | --- | --- |
| Home (`/`) | 0 | 0 | 19 |
| PDP (`/products/a11y-widget`) | 0 | 0 | 21 |
| Cart (`/cart`) | 0 | 0 | 17 |
| Checkout (`/checkout/:id`) | 0 | 0 | 19 |
| Account (`/account`, signed in) | 0 | 0 | 20 |
| Search (`/search?q=a11y`) | 0 | 0 | 19 |
| Admin overview (`/admin`) | 1 | 0 | 18 |
| Admin stores (`/admin/stores`) | 1 | 0 | 22 |
| Admin blog editor (`/admin/posts/new`) | 1 | 0 | 22 |

Run 1 recorded 3 findings in the disposable-DB register; run 2
recorded 0 and the register is empty.

### Fixed in Wave 0070 (1)

| # | Page | Rule | Severity | Fix |
| --- | --- | --- | --- | --- |
| A11Y-3 | Admin overview, admin stores, admin blog editor | `color-contrast` — "Elements must meet minimum color contrast ratio thresholds" | serious | `apps/storefront/src/admin.mjs`: the sidebar section-label `<h3>`s used `--admin-sidebar-dim #64748b` on the dark sidebar `#0f172a` (3.75:1, below WCAG 2 AA 4.5:1 for normal text). Changed to `#94a3b8` (6.96:1). |

Evidence (run 1): axe `color-contrast`, 11 nodes on each of the
three admin pages (`section[aria-label="Overview"] > h3`,
`... "Catalog" ...`, `... "Sales" ...`, and the other 8 section
labels). The fix was verified by run 2 (0 violations on all 9
pages). The register lives in the disposable test DB and a
re-audit resets it, so the recorded rows do not survive as
`fixed` rows — this document is the durable record.

### A11Y-2 CLOSED (Wave 0070)

The open finding from Wave 0066 (admin blog editor body field,
`<label>Body</label>` with no association) is closed: the form
now uses `<label for="post-body">Body</label>` +
`<textarea id="post-body" name="body">` (`admin.mjs:7176`),
and axe's `label` rule passes on `/admin/posts/new` in the
Wave 0070 audit (0 violations). The fix itself predates this
wave; this audit is the first evidence that it passes.

## Findings

### Fixed in this wave (1)

| # | Page | Rule | Severity | Fix |
| --- | --- | --- | --- | --- |
| A11Y-1 | PDP | `wcag2a` / `wcag412` (`label`) — "Form elements must have labels" | critical | `apps/storefront/src/render.mjs`: the review form's `<label>Review</label>` was not associated with its `<textarea name="body">` (no `for`/`id`, textarea not nested). Changed to `<label for="review-body">Review</label>` + `<textarea id="review-body" …>`. |

Evidence (first run, 12:09:43 IST): axe `label`, 1 node,
`<textarea name="body" rows="4" cols="60"></textarea>` on the
PDP, in the "Write a review" form. The finding was recorded in
the `reliability_a11y_findings` register by the audit runner
(`recordA11yFinding`, rule `wcag:wcag412`, severity `critical`).
The fix was verified by the re-audit (12:10:24 IST, 0
violations on the PDP). The register lives in the disposable
test DB and a re-audit resets it, so the recorded row does not
survive as a `fixed` row — this document is the durable record
of the finding and its fix. (The acknowledge → fix decision
path itself is covered by `reliability-a11y.test.mjs` and
`reliability-a11y-pages.test.mjs`.)

Why the first audit run missed it: the review form renders only
when `reviewForm.canReview` — a signed-in customer who bought
the product. The first run audited the PDP as a guest (0
violations); placing an order first exposed the buyer-only form.
Lesson recorded: audit the PDP (and account) in the post-purchase
state, not only as a guest.

### Open (1)

| # | Page | Rule | Severity | Owner / next step |
| --- | --- | --- | --- | --- |
| A11Y-2 | Admin blog editor (`/admin/posts`, body field) | Same pattern as A11Y-1: `<label>Body</label><br><textarea name="body">` with no association | (unaudited — severity not measured) | CLOSED 9 Nov 2026 (Wave 0070) — see the Wave 0070 re-audit section above; the form now uses `<label for="post-body">` + `<textarea id="post-body">` and axe reports 0 violations on `/admin/posts/new`. |

No other open findings. The register is empty after the final
re-audit (0 findings recorded in the final run).

## Manual checklist (what automation cannot check)

Checked by hand in the same Playwright session, on the real
rendered home page (final run):

- **Keyboard traversal / focus order:** 15 real Tab presses from
  the top of the home page. Order is DOM order and sensible:
  1. "Skip to content" (the skip link is FIRST — correct),
  2. store home link, 3. search input `#q`, 4. "Search" button,
  5. "Home", 6. "Shop", 7. "Account", 8. "Compare",
  9. "Gift quiz", 10. "Deals", 11. "Bundles", 12. "New arrivals",
  13. "Reviews", 14. "Brands", 15. "Wishlist". Focus never got
  lost (no stop landed on `<body>`).
- **Visible focus:** every stop showed a visible outline —
  `outline: solid 2px rgb(37, 99, 235)` (the accent colour,
  `:focus-visible` in the shell CSS). Result: pass.
- **Skip link + landmark:** skip link present, `href="#main"`,
  target `<main class="container" id="main">` exists. Result: pass.
- **Alt-text quality:** the home page's product images carry
  meaningful alt text, e.g. `alt="A11y Widget — blue ceramic
  mug"` (the product name plus a real description, not a
  filename or a repeated product name). The image is decorative
  nowhere — every `<img>` has a non-empty `alt`. Result: pass.
  (axe only checks alt *presence*; the quality judgement above
  is the manual part.)
- **Search label:** the header search input's `<label>` is
  visually hidden (`.skip-link` class) with a `placeholder` —
  axe passes it and a screen reader announces it, but the label
  is invisible to sighted users. Accepted as-is (deliberate
  pattern, not a violation); no change made.
- **Colour contrast on the real rendered pages:** covered by
  axe's `color-contrast` rule on all 6 pages (0 violations) plus
  the token ratios above. No manual contrast sampling was needed
  beyond that.

## What this audit does NOT claim

- axe-core checks the rules it can check. It does not judge
  whether alt text is *good* (only the manual pass above does),
  whether the tab order is *sensible* (only the manual pass
  does), or anything about screen-reader announcement order,
  zoom/reflow at 400%, reduced-motion, or cognitive load. None
  of those were tested.
- Only the default theme was audited. A store with a custom
  theme (custom tokens) can break contrast — theme validation
  rejects non-hex colours but does not check contrast ratios.
- 9 pages were audited as of Wave 0070 (the 6 storefront pages
  above + 3 admin pages: `/admin`, `/admin/stores`,
  `/admin/posts/new`). The returns flow, the signup wizard, and
  the agentic/API surfaces were not audited.
- The audit ran against seeded content (one product, one image).
  A store with real catalog content (long descriptions, many
  images, videos) needs its own pass.

## How to re-run

```sh
TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node tests/e2e/a11y-audit.mjs
```

It boots the local stack, runs axe over the 9 pages, runs the
manual checklist, records violations as
`reliability_a11y_findings` rows, and writes
`tests/e2e/a11y-report.json`. Findings are decided from the
admin page (`/admin/reliability/a11y`, permission
`reliability.a11y.manage`): acknowledge → fix, or wont_fix with
a reason — never silently dropped.
