# COMPONENT_STATES.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc (no valid near-equivalent). `UX_COMPONENT_INVENTORY.md`
records per-component WORKING / PARTIAL / MISSING status, not UI
states, so it could not be promoted for this requirement. The
states below were read from `apps/storefront/src/render.mjs` and
`admin.mjs` on 2026-11-08. Where a state was not found in code it
is listed as UNMEASURED, not described as if it existed.

## Verification basis

- `render.mjs`: empty states, not-found pages, disabled controls,
  draft/published gating. `admin.mjs`: `renderAdminPage`,
  not-found pages, CSRF-bound forms.
- No loading skeletons, toast/error banners, or skeleton screens
  were found in either file — see §5.

## 1. Empty states (rendered honestly, never invented content)

| Component | Empty state (verbatim behaviour) |
|---|---|
| Cart drawer / cart page | "Your cart is empty." (+ "Browse the shop" link on the cart page) |
| Listing pages (`renderListing`) | `<p class="muted">No products matched.</p>` (or the caller's `emptyMessage`) |
| Wishlist | "Your wishlist is empty. Save products you like and they will wait for you here." |
| Coupon on an empty cart | `coupon_empty_cart`: "Add something to your cart before applying a coupon." |
| PDP gallery | Honest empty state from `product_media` (no media → no gallery, never a stock photo) |
| Homepage sections | An empty source renders an honest empty state, never invented content (e.g. `/deals` is empty when no promotion runs) |
| Brand with no products | Still lists honestly (per-brand rendering notes in `render.mjs`) |
| Quiz | Budget input: "Leave empty for any price" |

## 2. Not-found states (404, owner-safe)

| Case | Behaviour |
|---|---|
| Unknown / draft policy (`/policies/:kind`) | 404 |
| Unknown store page / product / collection | 404 via the resolver (no invented page) |
| Admin: store not found | 404 page: "This store does not exist in your org." |
| Admin: company not found | 404 page: "This company does not exist in your org." |
| Cross-org admin access | 404 (org isolation — a cross-org read returns 404, never the other org's data) |
| Publishing from draft (voice/ad content) | 404 — a draft never renders; approve → publish is the only path to render |

## 3. Draft / approval states (content lifecycle)

Content that the AI drafts never renders until approved:
voice descriptions, ad copy, A+ sets, translations, size charts,
product videos, bundles, recommendations. Machines (all walked
through `state_transitions`):
`draft → approved → published`, `draft/approved → rejected`;
videos `draft → approved → published / rejected`;
translations `draft → approved → published`. Only published
rows render on the PDP / listing pages.

## 4. Disabled / gated states

- Every button on a working page has a functional backend or an
  explicitly disabled state; no dead controls were found in the
  §36/§39 build (`UX_COMPONENT_INVENTORY.md`).
- Contact form is flag-gated (`store_flags`); when off, it does
  not render as working.
- Admin POST forms without a valid CSRF token get 403
  (session-bound HMAC, fail-closed without `CSRF_SECRET`).
- A store with B2B off never sees a B2B code path (per-model
  feature flags in `store_flags`).
- Checkout: a discount that would push a line below the margin
  floor is refused at evaluation, not discovered after the sale.
- Signup completes with email verification QUEUED until a real
  provider connects; the store is limited until verified.

## 5. UNMEASURED — states not found in code

- Loading skeletons / spinners: none found in `render.mjs` /
  `admin.mjs`. Pages are server-rendered; there is no client
  loading-state contract to document yet.
- Toast / banner error states: no toast system found; errors
  surface as full-page 404/403 or form re-renders. Do not claim
  one exists.
- Offline state: the PWA service worker caches PWA assets + the
  offline page only; there is no per-component offline state.
- Accessibility states (focus, reduced-motion, screen-reader
  announcements): NOT audited — see `ACCESSIBILITY_AUDIT.md`
  (Builder E, wave 0066).
