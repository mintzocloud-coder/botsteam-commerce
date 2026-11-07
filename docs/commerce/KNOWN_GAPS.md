# KNOWN_GAPS.md — Autonomous Commerce V2

Source: Master Spec §0/§32. Status: 2026-11-07 (P3-03 TESTED).
Updated by dated amendment only. A gap is closed only by a verified
test + a commit, never by editing this file.

## External blockers (need the owner, not code)
- **PSP test keys** (P3-04: Razorpay/Stripe test account) — owner:
  "keys baad me" (7 Nov 13:28 IST). Blocks P3-04/05 checkout payments.
- **First supplier account** (P4) — blocks all live supplier adapters.
- **Cloud SQL backup fix** (Amazon Seller project, separate thread) —
  needs the owner's yes; NOT covered by any blanket authorization.
- **Flipkart app secret** (separate project) — awaited from the owner.

## Storefront gaps (spec §2–§9, §14–§17)
- No collections/categories tables or routes — **in progress (slice 1)**.
- No announcement bar, mega menu, mobile nav/bottom bar, wishlist,
  predictive search, cart drawer.
- No bundles / offers engine (P4); discounts stay 0 until P4.
- No blog/guides/reviews/UGC; no login/register/forgot-password
  (account is session-via-order); no /track-order or /order-status/[token].
- No multi-market / multicurrency / localization (stores carry only
  default_currency/default_country); no hreflang; no CMP; no DSAR.
- No admin UI of any kind (API only); no visual theme builder UI.
- No CDN; no CWV numbers; breakpoints + a11y + reduced-motion NOT audited.
- No CSRF tokens on cart forms (SameSite=Lax is the mitigation).
- Store status does NOT gate the storefront (verified domain +
  published pages do — known gap). Domain verification (DNS) not built.
- Sign-in by email link not built; per-placement customer sessions
  not swept (30-day expiry). Page archive has no API route.
- Category pages waited on the categories table since P1-02.

## Platform gaps (spec §20–§23, §25–§27, §29, §31)
- No analytics events/dashboards (P5); no marketing/campaigns (P4/P7);
  no AI CEO/agents (P6); no rate limits; no MFA; no browser E2E /
  a11y / load / SEO-crawl tests; no staging/prod deployment; rollback
  drill never rehearsed; no backup/PITR for this project's DBs.
- P3-01 limits: no order-status gate on session creation (P3-05);
  no capture-failure simulation (P3-06); settlements [] (P3-08).
- P3-02 limits: discount always 0 until P4; no FX for freight (rule
  currency pinned to store); no rule effective-dating; checkout page
  shows lines subtotal until P3-04 adds a pre-place price preview.
- P3-03 limits: only the 'test' provider has a webhook endpoint;
  mismatched/illegal events recorded-not-applied (P3-06); refund
  events record-only (P3-07).
- P0-07 Temporal half OPEN (no temporal CLI, Docker down, no workflow
  code yet; smoke test lands with the first workflow).

## Closed gaps (for the record)
- P3-03 org resolution: solved with payment_intent_refs (ADR-008).
- P2-12 E2E gaps (empty-theme crash, partial snapshot tokens, page
  publish API) — fixed in the item.
- P3-02 spoof fence, P3-01 shape/conformance — closed with tests.
