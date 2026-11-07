# POLICY_REQUIREMENTS.md — legal pages and trust

Source: Master Spec §13. Status: 2026-11-07 (P3-03 TESTED).
**Hard rule (P2-08, enforced in code): no legal text is ever
invented.** The footer links ONLY the standard pages the owner
actually published (terms / privacy / returns / FAQ / contact). A
draft or missing page never appears as a dead link, and no generic
legal text is generated for a store.

## How policy pages work today
- Legal pages are ordinary published pages (P2-02) with template
  bodies (`TEMPLATE_LEGAL`) that say, honestly, that the content is
  a template to be edited before publishing. The wizard creates 4
  legal pages as clearly-labelled template drafts.
- `/contact` validates and stores messages in `inbox_messages` as
  provider `contact-form` (idempotent by message_id). No email is
  sent in v1. No rate limit on the form yet (P8 hardening gap).
- Policy version in the order record, revision timestamps, approval
  workflow, market-specific translations: NOT built.

## Required / conditional pages (spec §13.1) — status
About + business identity, contact + support availability, shipping
& delivery, return & refund, cancellation, privacy, terms of sale,
payment disclosures, cookie policy + consent, warranty (if offered),
FAQ / track order / support, accessibility statement, subscription
terms (if offered), gift-card / store-credit terms (if offered),
customs / duties disclosures (by route/market), product safety /
recall / age-restriction notices (where needed), IP / DMCA process,
affiliate disclosures (where applicable), privacy data-request and
deletion workflows, statutory business disclosures (by market).
**All of these are the owner's words, per market, reviewed for the
operating jurisdictions.** A generalized template is NOT
country-specific legal advice and must never be presented as such.

## Consent and compliance engineering (not built yet)
- Consent management for non-essential cookies/ads where required;
  opt-out and revocation. No CMP yet.
- Data minimization, retention periods, encryption, subject-request
  fulfillment (DSAR export/deletion workflow). Not built.
- Accessibility target WCAG 2.2 AA (testing, not a substitute for
  legal assessment). Audit not run.

## Trust signals (enforced)
- Secure-payment indicators only for providers actually supported.
- Reviews only when genuine and verified. Realistic shipping times
  and return terms only. No fabricated purchase counts, no deceptive
  countdowns, no exaggerated compare-at discounts.
