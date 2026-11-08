// Real-Postgres tests for the Wave 0066 dead-letter queue admin
// pages (reliability-dlq-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66b node --test apps/storefront/src/reliability-dlq-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the integrator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { dlqPage, dlqRedriveRoute, dlqDiscardRoute } from "./reliability-dlq-pages.mjs";
import {
  relayOutbox,
  listDlq,
} from "../../../packages/commerce-core/src/reliability-dlq.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;
let deadDlqId;
let deadOutboxId;
let secondDlqId;

const url = (path) => new URL(`http://reliability-dlq.example.test${path}`);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-dlq-pages-org", "Reliability DLQ Pages Org"]);
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(randomUUID())],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(randomUUID())],
    );
    // Two dead-letter rows, built the real way: five failed relays each.
    const failingDeliver = async () => {
      throw new Error("destination refused the delivery");
    };
    const seedDead = async (key) => {
      const { rows: [row] } = await c.query(
        `INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key)
         VALUES ($1, 'https://example.test/hook', 'order.placed', '{"order":"1"}'::jsonb, $2) RETURNING id`,
        [orgId, key],
      );
      return row.id;
    };
    const first = await seedDead(`dlq-pages-first-${randomUUID()}`);
    const second = await seedDead(`dlq-pages-second-${randomUUID()}`);
    for (const outboxId of [first, second]) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await relayOutbox(c, orgId, { deliver: failingDeliver });
        if (attempt < 5) {
          await c.query("UPDATE outbox_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1", [outboxId]);
        }
      }
    }
    deadOutboxId = first;
    const rows = await listDlq(c, orgId, { status: "dead" });
    assert.equal(rows.length, 2);
    deadDlqId = rows.find((r) => r.outboxMessageId === first).id;
    secondDlqId = rows.find((r) => r.outboxMessageId === second).id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("dlq page renders dead rows with redrive/discard for the owner, denies a plain member", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => dlqPage(c, orgId, url("/admin/reliability/dlq"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Dead-letter Queue/);
  assert.match(page.html, /https:\/\/example\.test\/hook/);
  assert.match(page.html, /order\.placed/);
  assert.match(page.html, /destination refused the delivery/);
  assert.match(page.html, /Redrive/);
  assert.match(page.html, /Discard/);
  assert.match(page.html, /\/admin\/reliability\/dr/, "the page links the DR drill page");
  const anon = await asOrgClient((c) => dlqPage(c, orgId, url("/admin/reliability/dlq")));
  assert.equal(anon.status, 200);
  const denied = await asOrgClient((c) => dlqPage(c, orgId, url("/admin/reliability/dlq"), { memberId }));
  assert.equal(denied.status, 403);
});

test("redrive route retries the message; discard route drops the other; null memberId is denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => dlqRedriveRoute(c, orgId, {
    form: new URLSearchParams({ dlq_id: deadDlqId }), memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => dlqRedriveRoute(c, orgId, {
    form: new URLSearchParams({ dlq_id: deadDlqId }), memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  const stillDead = await asOrgClient((c) => listDlq(c, orgId, { status: "dead" }));
  assert.equal(stillDead.length, 2, "denied attempts changed nothing");

  const redriven = await asOrgClient((c) => dlqRedriveRoute(c, orgId, {
    dlqId: deadDlqId, memberId: ownerId, traceId: null,
  }));
  assert.equal(redriven.status, 303);
  assert.equal(redriven.redirect, "/admin/reliability/dlq");
  const afterRedrive = await asOrgClient((c) => listDlq(c, orgId));
  assert.equal(afterRedrive.find((r) => r.id === deadDlqId).status, "redriven");
  const { rows: [outbox] } = await asOrgClient(async (c) => {
    const r = await c.query("SELECT status, attempts FROM outbox_messages WHERE id = $1", [deadOutboxId]);
    return r;
  });
  assert.equal(outbox.status, "pending");
  assert.equal(outbox.attempts, 5, "attempts are kept across a redrive");

  const discarded = await asOrgClient((c) => dlqDiscardRoute(c, orgId, {
    form: new URLSearchParams({ dlq_id: secondDlqId }), memberId: ownerId, traceId: null,
  }));
  assert.equal(discarded.status, 303);
  const afterDiscard = await asOrgClient((c) => listDlq(c, orgId));
  assert.equal(afterDiscard.find((r) => r.id === secondDlqId).status, "discarded");
});
