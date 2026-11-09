# WhatsApp — Wave 0072

Real WhatsApp transport + cart recovery + Comment-to-DM funnel + festival
re-engagement, built on the wave-0060 notification sender. **No live Meta
transport is built in this wave**: the `test` provider records sends and
never sends; a connected `whatsapp` provider stays queued until a transport
lands. Nothing in this wave claims a delivery it did not make, and no live
Meta call is ever made.

## Design

- **Engine:** `packages/commerce-core/src/whatsapp.mjs`
- **Migration:** `0072_whatsapp.sql` — 5 tables, 13 state rows.
  - `wa_optins` — the opt-in machine (`NULL -> opted_in / opted_out`,
    `opted_in -> opted_out`, `opted_out -> opted_in`). A phone is usable
    ONLY with an `opted_in` row for `(org, store, phone)`;
    `customers.phone` alone never authorises a send.
  - `wa_messages` — one row per send attempt: template, class
    (`utility`/`marketing`), provider (`test`/`whatsapp`), status
    (`queued`/`sent`/`failed`/`skipped`) + a named reason.
    `cost_minor` stays NULL until a real provider reports a cost —
    never guessed, never zero. Dedupe is `UNIQUE (org_id,
    idempotency_key)` — the same key sends once, never twice.
  - `wa_funnels` — Comment-to-DM rules (keyword -> DM template + link).
    Keywords are stored lowercase.
  - `wa_funnel_events` — one row per matched comment.
  - `wa_campaigns` — festival re-engagement campaigns
    (`draft -> approved -> sent`).
- **Scheduler:** one job, `whatsapp_cart_recovery_sweep`
  (wired into `scheduler.mjs` dispatch).
- **Admin:** `/admin/whatsapp` + RBAC `whatsapp.manage` /
  `whatsapp.send`, 8 audited POST routes (provider status, templates,
  message queue, opt-ins, funnel rules + events).
- **API:** 7 routes (send, messages list, funnels CRUD-lite + toggle +
  test-event, opt-in) — see `openapi.json` (`owner-chat` tag pattern
  applies; WhatsApp routes carry the `whatsapp` tag). Contract check:
  router <-> OpenAPI 67/67, `docs.test.mjs` green.

## Provider model

`WHATSAPP_PROVIDERS = ["test", "whatsapp"]`. `resolveProvider` reads
the notification-provider status for channel `whatsapp`: a connected
`whatsapp` row resolves to `whatsapp`, anything else resolves to
`test`.

- `test` — records the send (`queued`, reason
  `test_provider_no_charge`, `cost_minor` NULL). Nothing is sent.
- `whatsapp` — the send is queued through the 0060 sender and stays
  queued (`skippedNeedsCredential` / `whatsapp_provider_no_transport`)
  until a real transport lands. Credentials live in the vault only
  (`vault://` refs); plaintext `auth_ref` is refused by
  `connectNotificationProvider`.

## Template registry

`WHATSAPP_TEMPLATES` — `class` drives the approval gate.

| Template | Class | Required params |
| --- | --- | --- |
| `order_confirm` | utility | `orderId` |
| `shipping_update` | utility | `orderId` |
| `cart_recovery` | utility | `cartId` |
| `festival_reengage` | marketing | `festivalName` |
| `funnel_dm` | utility | `keyword`, `commentRef` |

`price_drop` is deliberately NOT in the registry (see "Not built").

## Gates (all fail-closed, in order)

1. **E.164** — `WHATSAPP_E164_RE = /^\+[1-9][0-9]{7,14}$/`. A missing
   `+` is refused with `whatsapp_bad_phone`; no country code is ever
   guessed.
2. **Known template + required params** — unknown template
   `whatsapp_unknown_template`; missing param
   `whatsapp_template_param_missing`.
3. **Opt-in** — no opted-in `wa_optins` row
   `whatsapp_optin_missing`. The CMP consent machine (wave 0066) is
   visitor-token keyed with no phone field, so it CANNOT serve
   WhatsApp opt-in; this is a separate machine reusing the same
   pattern.
4. **Marketing approval** — marketing templates need an approved
   `ai_approvals` row through the EXISTING ai-manager flow
   (`requestApproval` / `decideApproval`; there is no second approval
   path). No row `whatsapp_approval_required`; row not approved
   `whatsapp_approval_not_approved`.
5. **Dedupe** — the same `(org, idempotency_key)` returns the existing
   `wa_messages` row with `deduped: true`, never a second send.

## Cart recovery sweep

`runWhatsappCartRecoverySweep` — abandoned carts (24 h default
threshold, configurable to 30 days max) with no prior WA recovery
send and no non-cancelled order. The phone comes ONLY from
`wa_optins` by `customer_id` — never from `customers.phone` without
opt-in. Per-cart SAVEPOINT: one bad cart never fails the sweep.

Returns `{ sent, queued, skipped }`. `sent` is always empty in this
wave (no transport exists, so nothing is ever actually delivered);
`queued` holds the messages handed to the notification outbox;
`skipped` names every cart not messaged with its reason:
`whatsapp_optin_missing`, `whatsapp_no_customer` (guest cart),
`wa_cart_recovery_already_sent`.

## Comment-to-DM funnels

`matchFunnelComment` — deterministic whole-word case-insensitive
keyword match (`"STOREX"` must NOT match `"STORE"`). On a match a
`wa_funnel_events` row is created; the DM goes out ONLY when an
opt-in exists for the commenter ref, else `dm_status='needs_optin'`.
A non-match creates no event row.

The commenter ref identifies the commenter: a UUID is read as a
`customer_id`, an E.164 phone as a phone. Any other ref cannot be
resolved to an opted-in phone, so the DM waits with `needs_optin` —
the ref is never treated as a phone number.

The matched DM always goes out as `funnel_dm` unless the funnel names
a registry template of its own — a comment carries no `orderId` /
`cartId` / `festivalName`, so a raw `dm_template` value that is not a
registry template can never resolve its required params (the
funnel-DM bug, fixed in this wave with regression tests asserting
`wa_messages.template = 'funnel_dm'`). Params are exactly
`{ keyword, commentRef, link }`.

`recordTestFunnelEvent` is the admin test helper: it opts the phone
in (source `funnel_test`) and simulates a comment from that phone, so
the full match -> DM path is exercised without a live IG connection.

**Live IG listening is NOT BUILT** (no IG connection, no Meta app
webhook) — funnel rules + manual/test events only. No scraper. Status
page says `instagram_listener_not_connected` plainly.

## Festival campaigns

`createFestivalCampaign` drafts a campaign (template must be a
marketing template; params must carry `festivalName`).
`approveFestivalCampaign` walks `draft -> approved` once the linked
`ai_approvals` row is approved. `runFestivalCampaign` sends one
marketing message per opted-in phone of the store, per-recipient
SAVEPOINT, deduped per `(campaign, phone)`, then walks the campaign
`approved -> sent`.

## Not built (honest)

- **Wishlist price-drop alerts** — no price-history table exists
  anywhere and wishlist `owner_hash` is a sha256 of a session/cart
  token, not attributable to a phone (`no_price_history`,
  `wishlist_not_attributable`). `price_drop` is deliberately absent
  from the template registry.
- **Live IG listening** — needs an IG connection + Meta app webhook
  (Harshal-side gate).
- **Live WhatsApp sending** — needs a Meta WhatsApp Business account
  + phone number + Cloud API access token + template approvals
  (Harshal-side gates). The full loop is proven on the `test`
  provider.

## Tests

- `packages/commerce-core/src/whatsapp.test.mjs` — 11/11 (engine +
  migration: opt-in machine, send gates, dedupe, cart-recovery
  sweep, funnel matching incl. the `funnel_dm` regression,
  campaigns).
- `apps/api/src/whatsapp-api.test.mjs` — 13 pass, 0 fail, 1 skipped
  (7 routes, auth, validation, contract 67/67).
- `apps/storefront/src/` admin + RBAC regression — 11/11
  (`/admin/whatsapp`, `whatsapp.manage`/`whatsapp.send`, 8 audited
  POST routes; `admin.test.mjs` 17/17, `rbac.test.mjs` 4/4).
- Full suite: see the wave record in
  `docs/commerce/IMPLEMENTATION_REPORT.md`.

## Harshal-side gates (not chased by this wave)

1. Meta WhatsApp Business account + phone number.
2. WhatsApp Cloud API access token (vault only).
3. Meta template approvals (utility + marketing templates).
4. Instagram account connection + Meta app webhook for live
   Comment-to-DM listening.
