# Shipment Tracking + NDR (Wave 0074)

Wave 0074 (2026-11-09, migration `0074_shipment_tracking_ndr.sql`):
strong tracking after shipping — the tracking ID is forwarded to the
customer the moment it arrives, the customer is messaged at EVERY
step with the parcel's current status, and strong NDR
(non-delivery) handling runs from order placement through dispatch
to delivered. This document is the design + operations record. The
per-wave record lives in `IMPLEMENTATION_REPORT.md` (Wave 0074
section) and the coverage record in `FEATURE_MATRIX.md`.

## 1. Design decisions

- **A shipment IS the fulfilment row.** No duplicate `shipments`
  table (Blueprint §61 anti-bloat). `fulfillments` (migration 0004)
  already carries `status`, `tracking_number`, `carrier`,
  `shipped_at`, `delivered_at`; `tracking_events` (0004) is the
  append-only carrier journey log. Wave 0074 adds the fine-grained
  journey vocabulary and the NDR machine on top, and derives the
  coarse fulfilment status from events.
- **Events are facts, never inventions.** A transition happens only
  from a recorded carrier event or an explicit owner action. Nothing
  in this wave invents a tracking event, a delivery, a customer
  message, or a carrier response.
- **Messages are queued, never claimed delivered.** Until a real
  message transport is connected, every customer message is QUEUED
  with a named reason (the 0060 sender's test provider records the
  send, nothing leaves the system). A queued message is reported as
  queued.

## 2. Shipment machine

Engine: `packages/commerce-core/src/shipments.mjs`.

Event vocabulary (closed, 8 codes):

| Event | Meaning |
|---|---|
| `label_created` | Carrier label created; tracking ID assigned |
| `picked_up` | Parcel picked up from the warehouse |
| `in_transit` | Parcel in transit between hubs |
| `out_for_delivery` | Parcel out for delivery |
| `delivered` | Delivered to the customer |
| `exception` | Carrier exception (delay, damage report, customs hold…) |
| `returned_to_origin` | Parcel returned to the seller |
| `lost` | Carrier declares the parcel lost |

Fulfilment status is derived from events by `walkMachine` on the
existing fulfilment machine:

- journey events (`label_created` … `out_for_delivery`, `exception`)
  → `shipped`
- `delivered` → `delivered`
- `returned_to_origin` → `cancelled` — this needed a NEW edge
  `shipped → cancelled` in the fulfilment CHECK; the 0004 CHECK
  already allowed `cancelled` as a status, only the transition was
  missing
- `lost` → `failed`

Terminal states (`delivered`, `cancelled`, `failed`) record later
events but move no status and send no further message — a late
carrier update never resurrects a closed shipment.

**Tracking-ID intake** (three paths, all owner-visible):

1. Manual entry by the owner (`POST /v1/shipments/:id/tracking`,
   or the admin page) — `recordTrackingId` stores the ID + carrier,
   writes a `label_created` event when none exists, and queues the
   FIRST customer message (template `tracking_id_shared`) immediately.
2. Carrier webhook (`POST /v1/shipments/:id/events`, `source=webhook`)
   — provider-gated, signature-verified (see §5), fail-closed.
3. Carrier polling (`tracking_poll` scheduler job, see §6).

**Idempotency.** `tracking_events` gains `carrier_event_id`,
`source` (`manual|webhook|poll|test`), `payload_hash`, and a
partial UNIQUE index on `(fulfillment_id, carrier_event_id)`.
A repeated carrier event is a dedupe — never a second row, never
a second customer message.

**Tables (migration 0074):**

- `shipment_carriers` — carrier registry: `code` (unique),
  `kind` (`webhook|poll|manual`), `status`
  (`needs_credential|configured|disabled`), `config` (JSONB —
  vault:// refs only, plaintext credentials refused by
  `registerShipmentCarrier`), `last_polled_at`, `last_error`.
  Built-in `test` carrier lives in code, not in this table.
- `shipment_tracking_refs` — the unauthenticated public-lookup
  mapping, see §7.
- `shipment_ndr_cases`, `ndr_attempts`, `ndr_reasons` — see §4.

## 3. Customer notifications at every step

On each shipment transition, the customer is messaged through the
wave-0060 notification sender (`queueNotification` /
`flushNotificationQueue`) — never a second sender.

- **Channel priority:** WhatsApp template first, via Wave 0072's
  `sendWhatsApp` (opt-in enforced inside `hasWhatsappOptIn` — the
  rule is reused, never re-implemented); else email to the
  customer address; else `{notified:false, reason:'shipment_no_contact'}`.
  No opt-in and no address is a named reason, never an exception
  and never a silent skip.
- **Templates** (one utility WhatsApp template per transition,
  added to `WHATSAPP_TEMPLATES` in `whatsapp.mjs`, each with
  `requiredParams: ["orderId"]`): `tracking_id_shared`,
  `tracking_picked_up`, `tracking_in_transit`,
  `tracking_out_for_delivery`, `tracking_delivered`,
  `tracking_exception`, `ndr_customer_contact`.
- **Idempotency key:** `track:<fulfillmentId>:<eventType>:<carrierEventId|occurredAt>`
  — a retried transition cannot double-message.
- **Honest status:** every message records its queue status +
  reason. Until a live transport is connected, messages stay
  QUEUED (test provider) and are reported as queued.

The FIRST message — the tracking ID itself — goes out as soon as
a tracking ID is recorded (`recordTrackingId` queues
`tracking_id_shared` before returning).

## 4. NDR machine

Engine: `packages/commerce-core/src/ndr.mjs`.

States: `ndr_raised → customer_contacted → rescheduled |
address_corrected | refused → rma | returned_to_origin`.

**Reason taxonomy** (closed list, seeded on first use — the wave-0062
returns-taxonomy pattern; `ndr_reasons` table, owner-manageable):

`customer_unavailable`, `address_issue`, `refused`,
`cod_payment_issue`, `damaged`, `other`.

**Behaviour:**

- On NDR raise (`openNdrCase`): one OPEN case per fulfilment
  (a second open case is refused with `ndr_case_already_open`);
  the customer is messaged immediately (template
  `ndr_customer_contact` — what to do + reply options); the
  attempt is recorded in `ndr_attempts` (append-only: attempt
  number, carrier reason, channel, timestamp).
- On contact (`contactNdrCustomer`): increments `attempt_count`.
  After `MAX_ATTEMPTS` (default 3, owner-configurable) with no
  resolution, further contact is refused with
  `ndr_max_attempts_reached` (409) and the case is escalated.
- **Customer replies** (`recordNdrCustomerReply`, via WhatsApp /
  owner chat) are recorded, never auto-interpreted. Free-text
  intent guessing is forbidden — the owner moves the case forward
  with an explicit action (`rescheduled`, `address_corrected`,
  `refused`), and a reschedule/address fix re-queues a carrier
  instruction (recorded in the case, never auto-sent to a live
  carrier without config).
- **Resolution:** `refused` offers RMA or return-to-origin.
  `returned_to_origin` records a `returned_to_origin` tracking
  event and walks the fulfilment to `cancelled`. RMA links to the
  existing wave-0062 returns machine.
- **Escalation** (`ndr_escalation_scan` scheduler job, see §6):
  an unresolved case past the 48-hour SLA writes an `ai_alerts`
  row and stamps `escalated_at`. The scan queues NO notification
  without a real recipient address.

## 5. Carrier registry + webhook security

- Registry: `shipment_carriers` (see §2). `test` carrier —
  deterministic scripted sequence
  `label_created → picked_up → in_transit → out_for_delivery → delivered`,
  one step per poll — exists for tests only and every event it
  produces is labelled `test`.
- **Webhook intake** (`POST /v1/shipments/:id/events`,
  `source=webhook`) requires a registered `kind=webhook` carrier
  in `configured` status with `config.signature_secret_ref`
  (a `vault://` ref) and a valid HMAC-SHA256 signature over the
  raw body in the `X-Carrier-Signature` header (timing-safe
  compare, `sha256=` prefix tolerated). An unsigned or
  mis-signed webhook is NEVER accepted (401
  `shipment_webhook_signature_invalid`). A webhook without a
  registered carrier fails closed
  (`shipment_carrier_not_registered`).
- **No credentials anywhere** in code, tests, or docs — config
  travels as `vault://` refs only.

## 6. Scheduler jobs

Both wired into `scheduler.mjs` dispatch (35 jobs total after
this wave) with dispatch tests:

- `tracking_poll` — polls configured carriers for shipments with
  no event in X hours. The `test` carrier advances its scripted
  sequence one step per poll. An unconfigured real carrier is
  SKIPPED with a named reason (`tracking_poll_carrier_unconfigured`)
  — the job never fails because a carrier has no credentials.
- `ndr_escalation_scan` — unresolved NDR cases past the 48-hour
  SLA → owner alert via `ai_alerts` + `escalated_at` stamp.

## 7. Public tracking + the RLS fix

- `GET /v1/track?tracking_id=&order_ref=` — public, both
  params required. A wrong pair and an unknown ID give
  byte-identical 404s (`tracking_not_found`) — never an
  enumeration oracle. The response is the event timeline + current
  status in plain words + the NDR notice with what-to-do when a
  case is open.
- Storefront `GET /track` (store resolved from the Host header)
  and `GET /orders/:id/track` (cart-token / customer-session gate)
  render the same timeline from real events only.
- **Integration fix (the RLS wall):** the first implementation
  returned 404 for a CORRECT unauthenticated pair, because
  `fulfillments` / `merchant_orders` / `stores` have FORCED RLS
  and an unscoped query returns zero rows — and a SECURITY
  DEFINER function owned by a non-superuser still hits FORCED
  RLS. Fixed per the `payment_intent_refs` (migration 0020) /
  `api_keys` (0064) precedent: a new `shipment_tracking_refs`
  table (`org_id`, `store_id`, `fulfillment_id`,
  `tracking_number`, `order_number`, `UNIQUE(tracking_number, order_number)`)
  with RLS ENABLED but deliberately NOT forced, so the function
  owner bypasses RLS while every other role still hits the
  `org_isolation` policy. A trigger
  (`maintain_shipment_tracking_ref`, on `fulfillments` INSERT /
  UPDATE OF `tracking_number`) maintains the refs, retires the
  old ref when a tracking number changes (the old pair stops
  resolving), and raises if the org is unresolvable; a
  best-effort backfill covered existing rows. The refs carry NO
  customer data — only the
  `(tracking_number, order_number) → (fulfillment_id, org_id)`
  mapping. `resolve_fulfillment_by_tracking(p_tracking_number, p_order_number)`
  reads ONLY the refs table; `resolvePublicShipment` resolves the
  org through it and re-reads the full row scoped by that org.

## 8. Admin + API surfaces

- Admin: `/admin/shipments` (list + filters by status/carrier,
  tracking timeline per shipment) and `/admin/shipments/ndr`
  (NDR queue with actions: contact customer, reschedule,
  address fix, mark RTO, escalate). NAV entries "Shipments" +
  "NDR". RBAC permissions `shipments.track.manage` +
  `shipments.ndr.manage` (owners always pass; POSTs CSRF-guarded).
- API (owner, `apps/api`): `POST /v1/shipments` (create from
  fulfilment), `POST /v1/shipments/:fulfillmentId/tracking`
  (record tracking ID), `POST /v1/shipments/:fulfillmentId/events`
  (carrier webhook intake), `GET /v1/shipments/:id`,
  `GET /v1/shipments` (status/carrier/limit/offset),
  `POST /v1/shipments/:id/ndr` (raise/resolve actions),
  `GET /v1/track?tracking_id=&order_ref=` (public).
  OpenAPI: `shipments` tag; `/docs` renders from it.
- Error mapping: `*_not_found` → 404; validation /
  unknown carrier → 400; bad webhook signature → 401;
  `ndr_max_attempts_reached` → 409; engine missing → 503
  `shipments_unavailable`.

## 9. Tests

Single-file `node --test` runs on `commerce_test_track`
(coordinator re-ran 9 Nov 2026):

- `packages/commerce-core/src/shipments.test.mjs` 11/11
  (10 engine + 1 refs/resolver)
- `packages/commerce-core/src/ndr.test.mjs` 9/9
- `apps/api/src/shipments-routes.test.mjs` 14/14
- `apps/storefront/src/shipments-admin.test.mjs` 6/6
- `apps/storefront/src/shipments-track.test.mjs` 5/5
- `packages/commerce-core/src/shipments-scheduler.test.mjs` 3/3
- `packages/commerce-core/src/scheduler.test.mjs` 7/7
  (33 → 35 jobs)
- Smoke: `notifications.test.mjs` 6/6, `whatsapp.test.mjs` 11/11

Coverage includes: illegal transitions refused; idempotent
duplicate events; tracking-ID-first-message queued;
every-transition message queued with the right template; NDR
taxonomy + attempt counting + max-attempt escalation; customer
reply linking; public track requiring both params + never
leaking other orders; webhook fail-closed without config;
poll job skip-with-reason.

## 10. Honest limits + Harshal-side gates

- No live carrier account or API/webhook credentials — the
  `test` carrier is the only working carrier and every event
  it produces is labelled test.
- No live message transport — customer messages are QUEUED
  via the test provider; flushing marks test rows sent,
  nothing leaves the system. No real email/SMS transport.
- No real carrier response is ever fabricated: an unknown
  carrier state stays unknown with a named reason.

Harshal-side gates (record, do not chase): (1) a real carrier
account + API/webhook credentials for live tracking events;
(2) a real message transport — WhatsApp WABA via Wave 0072,
or an email/SMS provider.
