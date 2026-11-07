# @botsteam-commerce/commerce-core

Commerce V2 domain core (P1-01 + P1-02): org / store / brand / merchant /
member schema plus product / variant / supplier mapping (Drizzle), Zod
insert validation, and RLS via migration SQL.

## Tables

- P1-01: `organizations`, `brands`, `stores`, `domains`, `merchants`,
  `organization_members`.
- P1-02: `suppliers`, `supplier_products`, `products`, `product_variants`,
  `product_options`, `product_option_values`, `variant_option_values`,
  `supplier_offers`.
- P1-03: `carts`, `cart_items`, `price_quotes`, `checkout_sessions`,
  `checkout_lines`.
- P1-04: `state_transitions` (global config, no RLS), `merchant_orders`,
  `merchant_order_lines`, `payment_intents`, `payment_events`,
  `supplier_purchases`, `fulfillments`, `tracking_events`,
  `return_requests`, `refunds`.
- P1-05: `audit_events`, `inbox_messages`, `outbox_messages`.
- P1-06: `fx_rates` (global, no RLS), `ledger_journals`,
  `ledger_accounts`, `ledger_entries`.
- P1-07: `customers`, `customer_addresses`, `customer_sessions`,
  `owner_roles`, `role_permissions`, `role_assignments`. Carts and
  orders now carry `customer_id` UUID FKs (ON DELETE SET NULL).
- P1-08: `policies`, `policy_decisions`.
- P1-09: `budgets`, `budget_reservations`, `kill_switches`.
- P1-10: `provider_credentials`, `provider_error_map`.
- P1-11: `owner_sessions` (RLS enabled, deliberately NOT forced —
  the SECURITY DEFINER resolver needs the owner bypass, same as
  customer_sessions in P1-07).
- P1-12: `trace_events` (RLS FORCED; append-only like audit_events;
  `audit_events.trace_id` stamps the trace that caused the row).
- P2-02: `themes` (at most one active per store — partial unique
  index; zero active renders with defaults), `pages` (slug unique
  per store; status on the table-driven machine), `page_blocks`
  (one block per position; settings fenced by the Zod
  discriminated union in validation.mjs).
- Deferred explicitly (later items, not omissions): categories,
  inventory_snapshots, landed_costs.

## Observability (P1-12, `src/trace.mjs`)

- One trace ID threads a request through everything it touched:
  the API accepts a client-supplied `X-Trace-Id` (or mints one),
  echoes it on every response, carries it as transaction-local
  `app.trace_id`, records one span per authenticated request, and
  stamps it on the audit rows the request wrote.
- Spans are recorded complete (one INSERT with started_at +
  ended_at); duration_ms is GENERATED. Spans are facts — never
  edited, never deleted. Attributes must NEVER contain secrets,
  tokens, PAN, CVV, or full card numbers.
- Spans exist ONLY for authenticated requests (org known) —
  anonymous requests get a trace ID in the header but no DB span,
  keeping the span table strictly tenant-scoped.
- The span is recorded BEFORE the response goes out, so the trace
  is complete by the time the client reads it.

## First-party API (P1-11, `apps/api/`)

- 12 routes, no framework. Auth is a Bearer owner/customer
  session token; the token hash discovers the org. Every handler
  runs in one transaction with app.org_id set — RLS confines
  every read and write. Prices come from the variant in the DB;
  the client can never supply a price.
- OpenAPI 3.1 (`openapi.json`) + Zod wire schemas
  (`src/schemas.mjs`): the router validates requests, the SDK
  parses responses, and a contract test pins router <-> OpenAPI
  agreement.
- Boundary: the anonymous cart token is NOT accepted by the API
  in v1 — carts are managed under a customer or owner session.
  Cart-token auth arrives with the storefront service (P2).

## Provider vault + error mapping

- Secrets NEVER live in this database. A credential row holds only
  a `vault://` reference into the vault (Secret Manager / KMS,
  resolved by the runtime at call time in P2) plus metadata. The
  fence is structural: `vault_ref` must start with `vault://`
  (CHECK) — a raw key cannot even be inserted, and no column exists
  that could hold one.
- A supplier credential MUST name its supplier row; a non-supplier
  credential MUST NOT. One credential per (org, provider, type,
  environment). Rotate = insert a new row + revoke the old one.
  Revoking needs a named member; a revoked credential stays as
  history. `expire_provider_credentials()` sweeps past-expiry rows.
- Every provider error code maps to one category: retryable
  (safe to retry after N seconds), rejected (the request is wrong),
  uncertain_write (may or may not have gone through — reconcile
  first, never blind-retry a write), blocked (account/auth/policy
  gate — stop and escalate). Unmapped codes map to **blocked**.
- The error map is GLOBAL (no RLS) and the app role has SELECT
  only — it is curated data, changed by migration. The 14 seeded
  rows (CJ/Razorpay/Stripe) are a starter set, NOT verified against
  live provider docs — check each at integration time (P2).

## Budgets + kill switches

- Money is held BEFORE it is spent. `reserve_budget()` locks part
  of a budget for one reference (row-locked; checks available funds,
  active budget, and kill switches). Unconfigured budget = no budget
  row = reserve fails. Reservations are the ONLY way money leaves a
  budget in v1.
- `budget_available()` = cap minus held+consumed in the period
  window (daily/weekly/monthly/all_time, UTC). A lowered cap can
  make it negative — the overrun is visible, not clamped.
- Reservation status: held -> consumed | released | expired (the
  table-driven machine). `expire_reservations()` sweeps past-expiry
  holds (a worker calls it; P1/P2).
- Kill switches are the emergency brake, independent of the AI.
  While engaged for a scope (or 'all'): reserve raises, and
  `evaluate_policy()` returns deny ('kill switch active: <scope>')
  — the brake beats any allow policy. One active switch per
  (org, scope). Engaging may be anonymous (a system circuit-breaker
  can engage); releasing always needs a named member.

## Policy engine (deterministic)

- Policies are DATA, not code. `evaluate_policy(org, action,
  context)` answers from the owner's policy rows and nothing else:
  same input => same decision. No LLM, no randomness.
- First matching policy wins (priority ASC, then created_at, then
  id — a total order, no ties). No match => **deny** (fail-closed).
- Every evaluation writes one append-only row to policy_decisions.
- Condition language: `{"and": [...]}`, `{"or": [...]}`, `{"not":
  ...}`, leaf `{field, op, value}` (= != < <= > >= in not_in) over
  amount_minor, currency, store_id, supplier_id, channel,
  actor_type. Unknown fields/ops/wrong types never match (false,
  never a raise). Policies have validity windows + is_active.
- The caller must have app.org_id set to the evaluated org; a
  mismatch RAISES (caller bug — never a silent deny or a decision
  logged under the wrong org).
- JS entry point: `evaluatePolicy(tx, orgId, action, context)` in
  `src/policy.mjs`.

## Access (roles + sessions)

- `has_permission(member_id, permission)`: true when the member's
  organization_members.role is 'owner' (owners can do everything);
  otherwise true only when a role assigned to the member grants the
  permission. 'admin'/'member'/'viewer' get NO implicit permissions.
- `resolve_customer_session(token_hash)`: returns (customer_id,
  org_id, store_id) for a live session, or no rows when unknown or
  expired. SECURITY DEFINER — the API calls it BEFORE it knows the
  org, and the token hash itself is the credential. It reads only
  customer_sessions (denormalized org_id), which is RLS-enabled but
  deliberately NOT forced; the app role is still fully RLS-enforced.
- A session's org must match its customer's org (trigger). Revoking a
  session is DELETE. Session tokens are stored as SHA-256 hashes only.
- Deleting a customer anonymizes their carts/orders (customer_id SET
  NULL) instead of deleting history.

## Ledger (double-entry)

- A journal groups entries into one balanced transaction. Balance is
  enforced PER CURRENCY by a DEFERRABLE constraint trigger at COMMIT —
  a journal is built entry-by-entry in one transaction, so the check
  cannot fire after each row.
- Ledger amounts are BIGINT minor units. An entry's currency must
  equal its account's currency; entry, account and journal must share
  one org.
- FX is pinned at entry time: foreign-currency entries carry fx_rate
  AND base_amount_minor = ROUND(amount × rate); reporting-currency
  entries carry no FX fields. Never edit a pinned rate — insert a new
  row; `get_fx_rate()` returns the latest currently-valid one.
- Ledger entries are append-only: corrections are reversing entries in
  a new journal, never edits or deletes.

## Journal (audit / inbox / outbox)

- `audit_events` is the event journal AND the audit trail: who did
  what to which entity. Append-only. The app records rows explicitly;
  no auto-audit triggers in v1.
- `inbox_messages` is idempotency for incoming provider events:
  UNIQUE (org, provider, message_id). The app inserts with
  ON CONFLICT DO NOTHING; "0 rows inserted" means "already seen".
- `outbox_messages` is the transactional outbox: written in the same
  transaction as the business change, delivered by a relay (P2/worker)
  via `claim_outbox_messages(limit)` — FOR UPDATE SKIP LOCKED, only due
  pending rows, attempts counted. A failed row is claimed again only
  after the app resets it to pending.
- Scrubbing rule: payload/details JSONB must NEVER contain PAN, CVV,
  full card numbers, or provider secrets. Only references (intent ids,
  event ids, last-4) belong here.

## State machines (table-driven)

`state_transitions` holds every legal (entity, from_status, to_status)
row; `from_status` NULL means "allowed initial status on INSERT". The
`enforce_state_transition` trigger reads `TG_TABLE_NAME` as the entity,
so a new transition is a new row, not new code. 56 rows seeded:
orders 15, intents 10, purchases 11, fulfillments 9, returns 7,
refunds 4.

## Money rules (enforced in the database, not just the app)

- All money is integer minor units — never floats.
- `price_quotes` are immutable (trigger raises on UPDATE/DELETE). A new
  price means a new quote row; "current" = latest row with
  `valid_from <= now < valid_until`.
- `checkout_lines.line_total_minor` is a generated column
  (`unit_price_minor * quantity`).
- `checkout_sessions.total_minor` is maintained only by the
  `sync_checkout_total` trigger; the app never writes it, and payment
  (P1-04) recomputes the total from lines instead of trusting it.
- Guest session tokens are stored as SHA-256 hashes only, never raw.
- A payment intent's amount/currency must equal the order total at
  INSERT (full payment only, no partial payments in v1). One active
  intent per order.
- Cumulative (pending + succeeded) refunds for an order can never
  exceed the order total.
- Order lines are immutable; payment and tracking events are
  append-only. Refunds are separate rows, never line edits.
- `payment_events.payload` must be scrubbed of PAN/CVV before insert
  (P1-05 audit rule will verify); never store raw card data.

## Layout

- `migrations/0001_p1_01_org_store.sql` — authority for DDL + RLS.
- `src/schema.mjs` — typed Drizzle mirror of the tables.
- `src/validation.mjs` — Zod insert schemas (first fence; DB CHECKs are second).
- `src/index.mjs` — `createDrizzle(pool)`; the caller supplies the `pg` Pool,
  this package never opens its own connection (ADR-006).

## Tenancy / RLS

Every table has row-level security, FORCED (applies even to the table owner).
A session declares its org with transaction-local `app.org_id`:

```sql
SELECT set_config('app.org_id', '<org-uuid>', true);
```

Unset `app.org_id` matches nothing — fail closed. `organizations` rows match
on their own id; all other tables match on `org_id`; `domains` match through
their store. One primary domain per store (partial unique index).

Superusers bypass RLS even when FORCED, so the app (and the tests) connect
as the non-superuser role `commerce_app`, never as the table owner; the
migration grants it the table privileges. See `docs/commerce/DEV_SETUP.md`.

## Run the tests

```sh
TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
```

Without `TEST_DATABASE_URL` the tests skip loudly. See
`docs/commerce/DEV_SETUP.md`.
