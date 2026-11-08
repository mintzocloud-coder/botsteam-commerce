# EVENT_SCHEMA.md — Autonomous Commerce V2

Source: Master Spec §27 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

Promoted from the code's own registries — there is no event
taxonomy in the Enterprise doc's §27 (checked 2026-11-08: §27
covers API failure recovery, duplicate-order prevention and
rollback, not an event schema), so the real sources are:
`ANALYTICS_EVENT_TYPES` in `packages/commerce-core/src/analytics.mjs`,
the `ai_events` bus in migration 0041, the outbox/inbox tables,
and the PSP webhook inbox (P3-03).

## Verification basis

- Read `analytics.mjs` (`ANALYTICS_EVENT_TYPES`, `recordAnalyticsFact`),
  migration 0041 (`ai_events`), migration 0046 (`ai_incidents` /
  `ai_probes`), and the outbox/inbox schema on 2026-11-08.

## 1. Analytics events (`analytics_facts`)

Canonical registry: `ANALYTICS_EVENT_TYPES`. **26 event types,
24 implemented, 2 not recorded.** `recordAnalyticsFact` refuses
an unknown type, refuses an unimplemented type, and requires a
`source_event_id` for dedup (re-insert is a duplicate, never a
double-count). Facts older than 24h are flagged `late`.

| Event | Source | Implemented | Notes |
|---|---|---|---|
| `order_placed` | storefront | yes | A checkout completed and an order was placed |
| `order_paid` | api | yes | A payment intent was captured; order confirmed paid |
| `order_refunded` | api | yes | A refund succeeded against an order |
| `payment_captured` | psp | yes | The PSP reported a capture |
| `payment_failed` | psp | yes | The PSP reported a failed payment |
| `chargeback_opened` | psp | yes | A chargeback was opened |
| `chargeback_resolved` | psp | yes | Resolved (won, lost, or accepted) |
| `settlement_imported` | api | yes | A PSP settlement batch was imported |
| `settlement_variance` | api | yes | A batch reconciled with a variance |
| `settlement_resolved` | api | yes | A variance was resolved by hand |
| `cart_created` | storefront | yes | A guest cart was created |
| `cart_item_added` | storefront | yes | A variant was added to a cart (`add_to_cart` is this event's alias) |
| `checkout_started` | storefront | yes | A checkout session was created for a cart |
| `supplier_registered` | api | yes | A supplier was registered |
| `capability_verified` | api | yes | A supplier capability was verified |
| `search_submitted` | storefront | yes | A buyer submitted a search query |
| `filter_applied` | storefront | yes | Listing filters applied (category, price, rating, availability) |
| `variant_selected` | storefront | yes | A variant was selected on a product page |
| `bundle_viewed` | storefront | yes | A bundle was shown on a product page |
| `bundle_added` | storefront | yes | A bundle was added to a cart |
| `recommendation_clicked` | storefront | yes | A buyer followed a product recommendation (`?rec=` naming a real recommendation) |
| `video_engaged` | storefront | yes | A buyer played a shoppable video |
| `support_contacted` | storefront | yes | A buyer submitted the contact form |
| `visual_search_submitted` | storefront | yes | A buyer submitted an image for visual search — only the derived signature (histogram + aHash) is stored, never the image or customer PII |
| `page_view` | storefront | **NO** | Consent-gated; not recorded yet — the funnel's first step is therefore unknown, never zero |
| `product_view` | storefront | **NO** | Consent-gated; not recorded yet |

Privacy rule (P5): passive browsing stays unrecorded — there is
no consent flow yet (0066 adds consent records + CMP config; the
recording gate itself is unchanged), and recording it without one
would break the rule. Explicit buyer actions are recorded like
cart and checkout actions.

## 2. AI event bus (`ai_events`, migration 0041)

Append-only. One row: `department`, `event_type` (1–100 chars),
`payload` JSONB, `related_entity_type`, `related_entity_id`,
`processed` boolean, `created_at`. A department publishes an
event, the CEO routes it, the receiving department acts. An event
is a fact (who, what, when, the payload) — never a claim that the
action already happened. Workflow triggers (`ai_workflows`) are
the closed set: `order_placed`, `refund_spike`, `roas_drop`,
`opportunity_found`, `risk_high`, `schedule_daily`.

## 3. Outbox / inbox (delivery events)

- `outbox_messages`: domain signals the system emits
  (`order.paid`, `order.refunded`, …). Wave 0066 adds the
  dead-letter queue (`reliability_dlq_messages`: dead → redriven /
  discarded; a redriven row that fails again returns to dead;
  redrive is an owner action from the admin page).
- `inbox_messages`: PSP webhook intake — signed, deduped,
  replay-safe (P3-03). Mismatched/illegal events are
  recorded-not-applied, never silently dropped.

## 4. Webhook events (PSP)

`POST /webhooks/psp/{provider}`. Only the `test` provider has a
live endpoint. Events are verified against server-side PSP state
before any order moves; a spoofed, duplicated, or out-of-order
webhook must fail closed (threat T01/T11 — see
`INCIDENT_RUNBOOK.md`).
