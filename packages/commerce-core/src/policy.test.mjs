import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createDrizzle, evaluatePolicy, policyInsertSchema } from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-08. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["policies", "policy_decisions"];
const EXPECTED_COLUMNS = {
  policies: ["id", "org_id", "name", "action", "effect", "priority", "conditions", "valid_from", "valid_until", "is_active", "created_by", "created_at", "updated_at"],
  policy_decisions: ["id", "org_id", "policy_id", "action", "context", "decision", "reason", "evaluated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function insertOrg(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
}

async function insertPolicy(client, orgId, fields) {
  const { rows: [p] } = await client.query(
    `INSERT INTO policies (org_id, name, action, effect, priority, conditions, valid_from, valid_until, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      orgId,
      fields.name ?? `p-${randomUUID()}`,
      fields.action,
      fields.effect,
      fields.priority ?? 100,
      fields.conditions ? JSON.stringify(fields.conditions) : null,
      fields.validFrom ?? null,
      fields.validUntil ?? null,
      fields.isActive ?? true,
    ],
  );
  return p.id;
}

async function evaluate(client, orgId, action, context) {
  const { rows } = await client.query("SELECT * FROM evaluate_policy($1, $2, $3::jsonb)", [orgId, action, JSON.stringify(context ?? {})]);
  return rows[0];
}

test("p1-08: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 2, "both tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-08: RLS is enabled AND forced on both tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-08: one org_isolation policy per table + engine functions exist", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 2, "org_isolation policy on every table");
  const fn = await ctx.app.query("SELECT proname FROM pg_proc WHERE proname IN ('evaluate_policy', 'policy_condition_matches')");
  assert.equal(fn.rows.length, 2, "engine functions exist");
});

test("p1-08: no policy matches => deny, and the decision is logged", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "deny"));
  const result = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", { amount_minor: 1000, currency: "USD" }));
  assert.equal(result.decision, "deny");
  assert.equal(result.policy_id, null);
  assert.equal(result.reason, "no matching policy");
  const logged = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT decision, reason, policy_id FROM policy_decisions WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(logged.length, 1, "every evaluation writes one decision row");
  assert.equal(logged[0].decision, "deny");
  assert.equal(logged[0].policy_id, null);
});

test("p1-08: allow policy with an amount cap — under the cap allows, over it denies", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "cap"));
  const policyId = await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, {
      name: "small-buys",
      action: "supplier.purchase",
      effect: "allow",
      conditions: { field: "amount_minor", op: "<=", value: 50000 },
    }),
  );
  const under = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", { amount_minor: 40000, currency: "USD" }));
  assert.equal(under.decision, "allow");
  assert.equal(under.policy_id, policyId);
  const over = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", { amount_minor: 60000, currency: "USD" }));
  assert.equal(over.decision, "deny", "over the cap no policy matches, so fail-closed deny");
  assert.equal(over.policy_id, null);
});

test("p1-08: first match wins by priority — a broad deny at priority 10 beats an allow at 20", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "prio"));
  const denyId = await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, { name: "block-all-buys", action: "supplier.purchase", effect: "deny", priority: 10 }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, { name: "allow-buys", action: "supplier.purchase", effect: "allow", priority: 20 }),
  );
  const first = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "supplier.purchase", { amount_minor: 100 }));
  assert.equal(first.decision, "deny");
  assert.equal(first.policy_id, denyId);
  // Same two policies, priorities swapped: the allow now wins.
  const org2 = randomUUID();
  await asOrg(ctx.app, org2, (c) => insertOrg(c, org2, "prio2"));
  await asOrg(ctx.app, org2, (c) =>
    insertPolicy(c, org2, { name: "block-all-buys", action: "supplier.purchase", effect: "deny", priority: 20 }),
  );
  const allowId = await asOrg(ctx.app, org2, (c) =>
    insertPolicy(c, org2, { name: "allow-buys", action: "supplier.purchase", effect: "allow", priority: 10 }),
  );
  const second = await asOrg(ctx.app, org2, (c) => evaluate(c, org2, "supplier.purchase", { amount_minor: 100 }));
  assert.equal(second.decision, "allow");
  assert.equal(second.policy_id, allowId);
});

test("p1-08: require_approval effect and the JS helper agree with SQL", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "approval"));
  const policyId = await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, {
      name: "big-refunds-need-owner",
      action: "refund.issue",
      effect: "require_approval",
      conditions: { field: "amount_minor", op: ">", value: 100000 },
    }),
  );
  const viaSql = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "refund.issue", { amount_minor: 150000 }));
  assert.equal(viaSql.decision, "require_approval");
  assert.equal(viaSql.policy_id, policyId);
  const small = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "refund.issue", { amount_minor: 5000 }));
  assert.equal(small.decision, "deny", "small refund matches nothing => deny, not silent allow");
  // The JS entry point returns the same decision.
  const db = createDrizzle(ctx.app);
  const viaJs = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    return evaluatePolicy(tx, orgId, "refund.issue", { amount_minor: 150000 });
  });
  assert.equal(viaJs.decision, "require_approval");
  assert.equal(viaJs.policyId, policyId);
});

test("p1-08: condition language — and/or/not, in/not_in, strings, unknown fields and bad ops never match", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "conds"));
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, {
      name: "usd-or-eur-chat",
      action: "ads.spend",
      effect: "allow",
      conditions: {
        and: [
          { field: "currency", op: "in", value: ["USD", "EUR"] },
          { or: [{ field: "channel", op: "=", value: "chat" }, { not: { field: "actor_type", op: "=", value: "ai_ceo" } }] },
        ],
      },
    }),
  );
  const yes = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "ads.spend", { currency: "EUR", channel: "web", actor_type: "owner" }));
  assert.equal(yes.decision, "allow", "EUR + web + owner: in-list true, not-ai_ceo true");
  const noChannel = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "ads.spend", { currency: "USD", channel: "web", actor_type: "ai_ceo" }));
  assert.equal(noChannel.decision, "deny", "ai_ceo on web: neither or-branch true");
  const noCurrency = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "ads.spend", { currency: "INR", channel: "chat", actor_type: "ai_ceo" }));
  assert.equal(noCurrency.decision, "deny", "INR is not in the list");
  // Unknown field / unknown op / wrong types never match — the engine
  // returns false instead of raising, so evaluation falls through.
  const bad = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT policy_condition_matches($1::jsonb, $2::jsonb) AS ok", [
      JSON.stringify({ field: "secret_field", op: "=", value: "x" }),
      JSON.stringify({ secret_field: "x" }),
    ]);
    const unknownField = rows[0].ok;
    const { rows: rows2 } = await client.query("SELECT policy_condition_matches($1::jsonb, $2::jsonb) AS ok", [
      JSON.stringify({ field: "amount_minor", op: "~~", value: 5 }),
      JSON.stringify({ amount_minor: 5 }),
    ]);
    const unknownOp = rows2[0].ok;
    const { rows: rows3 } = await client.query("SELECT policy_condition_matches($1::jsonb, $2::jsonb) AS ok", [
      JSON.stringify({ field: "amount_minor", op: "<", value: "five" }),
      JSON.stringify({ amount_minor: 5 }),
    ]);
    const wrongType = rows3[0].ok;
    return { unknownField, unknownOp, wrongType };
  });
  assert.equal(bad.unknownField, false);
  assert.equal(bad.unknownOp, false);
  assert.equal(bad.wrongType, false);
});

test("p1-08: validity windows and inactive policies do not match", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "window"));
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, { name: "future", action: "price.change", effect: "allow", validFrom: "2999-01-01T00:00:00.000Z" }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, { name: "past", action: "price.change", effect: "allow", validUntil: "2000-01-01T00:00:00.000Z" }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, { name: "off", action: "price.change", effect: "allow", isActive: false }),
  );
  const result = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "price.change", {}));
  assert.equal(result.decision, "deny", "future, past, and inactive policies all fail to match");
  // A live window does match.
  await asOrg(ctx.app, orgId, (c) =>
    insertPolicy(c, orgId, {
      name: "live",
      action: "price.change",
      effect: "allow",
      validFrom: "2000-01-01T00:00:00.000Z",
      validUntil: "2999-01-01T00:00:00.000Z",
    }),
  );
  const live = await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "price.change", {}));
  assert.equal(live.decision, "allow");
});

test("p1-08: policy_decisions are append-only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "append"));
  const decisionId = await asOrg(ctx.app, orgId, async (client) => {
    const r = await evaluate(client, orgId, "listing.publish", {});
    const { rows } = await client.query("SELECT id FROM policy_decisions WHERE org_id = $1", [orgId]);
    assert.equal(r.decision, "deny");
    return rows[0].id;
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("UPDATE policy_decisions SET decision = 'allow' WHERE id = $1", [decisionId]), /append-only/);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("DELETE FROM policy_decisions WHERE id = $1", [decisionId]), /append-only/);
  });
});

test("p1-08: RLS isolation — each org sees only its own policies and decisions", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "pol-a"], [orgB, "pol-b"]]) {
    await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, slug));
    await asOrg(ctx.app, orgId, (c) => insertPolicy(c, orgId, { name: "allow-all", action: "listing.publish", effect: "allow" }));
    await asOrg(ctx.app, orgId, (c) => evaluate(c, orgId, "listing.publish", {}));
  }
  for (const orgId of [orgA, orgB]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    assert.equal(counts.policies, 1);
    assert.equal(counts.policy_decisions, 1);
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TABLES) assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
});

test("p1-08: evaluating another org without switching org raises (caller bug, never a silent deny)", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(ctx.app, orgA, (c) => insertOrg(c, orgA, "closed-a"));
  await asOrg(ctx.app, orgB, (c) => insertOrg(c, orgB, "closed-b"));
  await asOrg(ctx.app, orgB, (c) => insertPolicy(c, orgB, { name: "allow-all", action: "listing.publish", effect: "allow" }));
  // app.org_id is orgA, but the call asks about orgB: the engine
  // raises instead of returning a deny that would look like a
  // legitimate policy outcome for orgB.
  await assert.rejects(
    asOrg(ctx.app, orgA, (c) => evaluate(c, orgB, "listing.publish", {})),
    /does not match the evaluated org/,
  );
  // No decision row was written for either org by the failed call.
  const counts = await asOrg(ctx.app, orgB, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM policy_decisions WHERE org_id = $1", [orgB]);
    return rows[0].n;
  });
  assert.equal(counts, 0, "a rejected evaluation writes no decision row");
});

test("p1-08: Zod rejects bad effects, negative priorities, and malformed conditions", { skip: !hasDb && skipReason }, () => {
  assert.equal(
    policyInsertSchema.safeParse({ orgId: randomUUID(), name: "x", action: "a.b", effect: "maybe", priority: 1 }).success,
    false,
  );
  assert.equal(
    policyInsertSchema.safeParse({ orgId: randomUUID(), name: "x", action: "a.b", effect: "allow", priority: -1 }).success,
    false,
  );
  assert.equal(
    policyInsertSchema.safeParse({
      orgId: randomUUID(),
      name: "x",
      action: "a.b",
      effect: "allow",
      conditions: { field: "amount_minor", op: "~~", value: 5 },
    }).success,
    false,
  );
  assert.equal(
    policyInsertSchema.safeParse({ orgId: randomUUID(), name: "x", action: "a.b", effect: "allow", conditions: { and: [] } }).success,
    false,
    "an empty and-list is malformed",
  );
  assert.equal(
    policyInsertSchema.safeParse({ orgId: randomUUID(), name: "x", action: "a.b", effect: "allow", conditions: { field: "amount_minor", op: "<=", value: 100 } }).success,
    true,
  );
});
