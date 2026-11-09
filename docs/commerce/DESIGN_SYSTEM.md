# DESIGN_SYSTEM.md — storefront tokens and components

Source: Master Spec §3. Status: 2026-11-07 (P3-03 TESTED). This is the
documented state of the system as built; the tokenized component
library (§3.3) is PARTIAL — the tokens below are real and enforced
by tests, the full component inventory is a Phase 2 job.

## Tokens (real, in `themes`)
A theme carries 6 hex colors, 2 fonts and spacing. At most one active
theme per store; zero active renders with built-in defaults
(`resolveTokens` deep-merges over `DEFAULT_TOKENS` before validating;
non-hex still fails — P2-12). Empty `{}` themes are real data (the
wizard stores them) and must render.

- Colors: primary / secondary / accent / success / warning / error
  (hex, validated). No dark mode yet.
- Type: two font families; accessible sizes (audit not run — see
  KNOWN_GAPS).
- Spacing: consistent scale; container width flexible; generous
  whitespace; horizontal gutters consistent.

## Breakpoints (spec §3.2 — targets, NOT yet verified)
Mobile 320–767, tablet 768–1023, desktop 1024+. Grid: mobile 2 cols,
tablet 2–3, desktop 3–5 / auto-fit. Verify at 320, 375, 390, 768,
1024, 1440 and ultra-wide — NOT run yet (KNOWN_GAPS).

## Components (as rendered today)
- **Shell:** header (nav from published pages), footer (legal links
  from published standard pages only), breadcrumbs on PDP/listing.
- **Catalog:** product card (media, title, price from minor units),
  listing (filter form, sort, 12/page pagination), PDP (gallery,
  variant select, qty stepper, add-to-cart form).
- **Commerce:** cart page (lines, qty, remove), checkout form
  (contact/shipping), order confirmation (cart-token gated),
  account pages (orders, addresses, returns).
- **States:** 404 for unknown host/page/product; empty states on
  search/listing; skeletons NOT built; toasts/modals/drawers NOT
  built (cart drawer is slice 2/3).
- **Missing (§3.3):** buttons (loading/disabled variants), search
  combobox, OTP entry, sliders, price block with compare-at, rating
  summary, review tile, collection tile, campaign banner, variant
  swatches, size-guide modal, accordion/tabs, pagination/load-more
  component, promo block, testimonials, video tile, compare table,
  cookie consent UI, localization selector, mobile bottom tab bar.

## Admin dashboard (Wave 0070 — visual redesign, 2026-11-09)
Source: one choke point, `renderAdminPage({ orgName, title, body })`
in `apps/storefront/src/admin.mjs`. Inline `<style>` only — no `.css`
files, no new dependencies, no JavaScript in admin.

- **Layout:** left sidebar (260px, sticky, full height, dark slate
  #0f172a) + top bar (org name) + main content (max-width 1200px,
  #f1f5f9 background). Sidebar collapses to a top strip below 768px.
- **Sidebar groups:** Overview; Catalog (Stores, Products, Theme, Blog,
  Reviews, Imports, PIM, PIM Verticals, Merchandising); Sales (Orders,
  Customers, Discounts, B2B + branches/pro-forma/contracts/collections/
  EDI, B2B2C, Pre-orders, Digital Deliveries, Curated Boxes, D2C,
  Vendors, Distributors); Marketing (Ads Hub, Agentic, Videos, Live
  Events, Strategy, P1/P2 Growth); Intelligence (all BI pages);
  Experience (all CX pages); Operations (Scheduler, Notifications, EDI,
  Marketplace Connectors, Substitutes, Acceptance §63); AI (AI Brain);
  Platform (Roles, SaaS Billing, API Keys, Partners, App Marketplace);
  Reliability (SLOs, Alert Routes, DR Drill, DLQ, CDN, Rate Limits,
  Search Analytics, MFA, DSAR, Consent, Retention, Accessibility).
  `ADMIN_NAV` is the single source of truth (exported, 90 entries on
  the combined tree; 84 in the through-0070 pushed tree);
  any entry not in a group renders under "More".
- **Overview:** five stat cards (Stores, Products, Orders, Customers,
  Active promotions — same text, restyled); revenue-per-currency card
  (currencies never mixed); quick links as cards; recent orders as a
  styled table.
- **Tables:** shared `table()` helper wraps output in
  `.admin-table-wrap` (horizontal scroll on small screens); empty state
  stays `<p>Nothing here yet.</p>`.
- **Forms/buttons:** one shared style — inputs/selects 8px 10px,
  1px #cbd5e1 border, 6px radius; buttons #2563eb bg, white text,
  hover #1d4ed8; `:focus-visible` 2px solid #2563eb outline, 2px offset.
- **Palette:** --admin-bg #f1f5f9; --admin-surface #ffffff;
  --admin-ink #0f172a; --admin-muted #475569; --admin-line #e2e8f0;
  --admin-accent #2563eb; --admin-sidebar-bg #0f172a;
  --admin-sidebar-ink #cbd5e1; --admin-sidebar-dim #94a3b8.
  (The dim was #64748b at first — 3.75:1 on the sidebar, failing WCAG
  2 AA; #94a3b8 is 6.96:1 and passes. See ACCESSIBILITY_AUDIT.md.)
  Type: system-ui stack, 15px/1.5. All text ≥ 4.5:1 contrast.
- **Known gap:** no active-page highlight in the sidebar
  (renderAdminPage does not know the current path).

## Rules
- Every DB/request value through `escapeHtml`. Apostrophes render as
  `&#39;` — assertions must match the escaped form.
- Prices format from integer minor units (1999 = ₹19.99).
- No fake urgency, no fake badges, no intrusive popups. A badge
  (New / Best Seller / Sale / Limited Stock) appears only when the
  underlying fact supports it.
- Images: aspect-ratio variants (square/portrait/landscape),
  object-fit, reserved dimensions (no layout shift). AVIF/WebP +
  lazy-load NOT implemented yet.
- Accessibility target: WCAG 2.2 AA. Keyboard control, visible
  focus, screen-reader labels, semantic headings, reduced-motion
  support — NOT audited yet (KNOWN_GAPS).
