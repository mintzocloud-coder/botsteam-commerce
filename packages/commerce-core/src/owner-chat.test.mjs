// @botsteam-commerce/commerce-core — Owner Single-Chat UI tests (Wave 0071).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_chat_a node --test packages/commerce-core/src/owner-chat.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  walkMachine, setPolicy, createOpportunity, createActionPlan,
  requestApproval, listPendingApprovals, transitionPlan, executePlan,
} from "./ai-manager.mjs";
import {
  parseOwnerChatIntent,
  createConversation,
  listConversations,
  getConversation,
  archiveConversation,
  postOwnerMessage,
} from "./owner-chat.mjs";

const TABLES = ["owner_conversations", "owner_messages"];
const EXPECTED_COLUMNS = {
  owner_conversations: ["id", "org_id", "title", "status", "created_at", "updated_at"],
  owner_messages: ["id", "org_id", "conversation_id", "role", "text", "intent", "action_plan_id", "approval_id", "execution_ref", "created_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, name) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brand.id, `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomUUID().slice(0, 8)}`, name],
    );
    return product;
  });
}

async function seedPaidOrders(orgId, storeId) {
  // Two paid orders today (2 x 1999 + 1 x 2500 = 6498) and one
  // still-placed order (1 x 999) that must NOT be counted.
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brand.id, `chat-widget-${randomUUID().slice(0, 8)}`, "Chat Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `CHAT-1-${randomUUID().slice(0, 8)}`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const mkOrder = async (qty, unitPrice, status, n) => {
      const { rows: [cart] } = await c.query(
        "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
        [storeId, createHash("sha256").update(`chat-cart-${n}-${randomUUID()}`).digest("hex")],
      );
      const { rows: [checkout] } = await c.query(
        "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
        [cart.id],
      );
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency) VALUES ($1, $2, $3, 'placed', 'USD') RETURNING id",
        [storeId, checkout.id, orderNumber],
      );
      await c.query(
        "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
        [order.id, variant.id, quote.id, qty, unitPrice],
      );
      if (status !== "placed") {
        await c.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, order.id]);
      }
      return { id: order.id, orderNumber };
    };
    const first = await mkOrder(2, 1999, "paid", 1);
    await mkOrder(1, 2500, "paid", 2);
    await mkOrder(1, 999, "placed", 3);
    return first;
  });
}

async function newConversation(orgId, title) {
  return asOrg(ctx.app, orgId, (c) => createConversation(c, orgId, title ? { title } : {}));
}

async function post(orgId, conversationId, text) {
  return asOrg(ctx.app, orgId, (c) => postOwnerMessage(c, orgId, conversationId, text));
}

test("owner-chat: migration 0071 creates both tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 2, "both wave-0071 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 2);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 2, "org_isolation policy on every table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "755 (through 0069) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const byEntity = await ctx.app.query(
    "SELECT COUNT(*)::int AS n FROM state_transitions WHERE entity = 'owner_conversations'",
  );
  assert.equal(byEntity.rows[0].n, 3, "NULL->active, active->archived, archived->active");
});

test("owner-chat: voice_turns links to a conversation via the 0071 FK (0068 skipped it)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "voice-link");
  const conversation = await newConversation(orgId);
  // Column exists, nullable, exactly one FK to owner_conversations with ON DELETE SET NULL.
  const cols = await ctx.app.query(
    "SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'voice_turns' AND column_name = 'conversation_id'",
  );
  assert.equal(cols.rows.length, 1, "voice_turns.conversation_id exists");
  assert.equal(cols.rows[0].is_nullable, "YES", "the link is nullable");
  const fks = await ctx.app.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'voice_turns'::regclass AND contype = 'f' AND pg_get_constraintdef(oid) LIKE '%conversation_id%'",
  );
  assert.equal(fks.rows.length, 1, "exactly one FK on voice_turns.conversation_id");
  assert.match(fks.rows[0].def, /REFERENCES owner_conversations\(id\) ON DELETE SET NULL/);
  // NULL is allowed; a dangling id is refused by the FK; a real id links.
  // (The refusal runs under a SAVEPOINT: a failed INSERT would
  // abort the transaction, so the check is isolated from the
  // inserts it brackets.)
  const sessionId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("INSERT INTO voice_sessions (org_id) VALUES ($1) RETURNING id", [orgId]);
    return s.id;
  });
  const unlinked = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "INSERT INTO voice_turns (org_id, session_id, direction) VALUES ($1, $2, 'in') RETURNING id, conversation_id",
      [orgId, sessionId],
    );
    return row;
  });
  assert.equal(unlinked.conversation_id, null, "NULL link is allowed");
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("SAVEPOINT fk_check");
    let refused = null;
    try {
      await c.query("INSERT INTO voice_turns (org_id, session_id, direction, conversation_id) VALUES ($1, $2, 'in', $3)", [orgId, sessionId, randomUUID()]);
    } catch (err) {
      refused = err;
    }
    await c.query("ROLLBACK TO SAVEPOINT fk_check");
    await c.query("RELEASE SAVEPOINT fk_check");
    assert.ok(refused, "a dangling conversation_id is refused");
    assert.equal(refused.code, "23503", "the refusal is the FK, not RLS");
  });
  const linked = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "INSERT INTO voice_turns (org_id, session_id, direction, conversation_id) VALUES ($1, $2, 'in', $3) RETURNING id, conversation_id",
      [orgId, sessionId, conversation.id],
    );
    return row;
  });
  assert.equal(linked.conversation_id, conversation.id, "a real conversation id links");
});


test("owner-chat: conversation machine walks active -> archived -> active and rejects illegal jumps", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "machine");
  const conversation = await newConversation(orgId);
  assert.equal(conversation.status, "active");
  assert.equal(conversation.title, "New chat");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      walkMachine(c, "owner_conversations", "owner_conversations", conversation.id, "cancelled"),
      (err) => err.code === "invalid_transition",
      "active cannot jump to cancelled — there is no such edge",
    );
  });
  await asOrg(ctx.app, orgId, (c) => archiveConversation(c, orgId, conversation.id));
  const archived = await asOrg(ctx.app, orgId, (c) => getConversation(c, orgId, conversation.id));
  assert.equal(archived.conversation.status, "archived");
  await asOrg(ctx.app, orgId, async (c) => {
    await walkMachine(c, "owner_conversations", "owner_conversations", conversation.id, "active");
  });
  const reopened = await asOrg(ctx.app, orgId, (c) => getConversation(c, orgId, conversation.id));
  assert.equal(reopened.conversation.status, "active");
  // An explicit title is kept, never overwritten by a later message.
  const titled = await newConversation(orgId, "My shop chat");
  assert.equal(titled.title, "My shop chat");
  await post(orgId, titled.id, "aaj ke orders kya hain");
  const kept = await asOrg(ctx.app, orgId, (c) => getConversation(c, orgId, titled.id));
  assert.equal(kept.conversation.title, "My shop chat");
});

test("owner-chat: intent parsing covers the closed Hindi + English vocabulary and unknown input", { skip: !hasDb && skipReason }, async () => {
  const cases = [
    ["haan kar do", "approve"],
    ["HAAN", "approve"],
    ["yes", "approve"],
    ["ok do it", "approve"],
    ["approve", "approve"],
    ["हाँ कर दो", "approve"],
    ["nahi", "reject"],
    ["nahi mat karo", "reject"],
    ["no", "reject"],
    ["reject", "reject"],
    ["don't", "reject"],
    ["नहीं", "reject"],
    ["aaj ke orders kya hain", "status_today"],
    ["today's sales", "status_today"],
    ["aaj bikri kitni hui", "status_today"],
    ["aaj ka status batao", "status_today"],
    ["today revenue", "status_today"],
    ["suggestion batao", "list_suggestions"],
    ["koi sujhav do", "list_suggestions"],
    ["kya karun", "list_suggestions"],
    ["suggest something", "list_suggestions"],
    ["order ORD-000123 dikhao", "lookup_order"],
    ["order ORD-000123", "lookup_order"],
    ["store SEEANS", "lookup_store"],
    ["dukaan Sharma dikhao", "lookup_store"],
    ["product Widget", "lookup_product"],
    ["nayi dukaan banao", "create_store"],
    ["new store", "create_store"],
    ["create a new store", "create_store"],
    ["help", "help"],
    ["madad karo", "help"],
    ["kya kar sakte ho", "help"],
    ["hello duniya", "unknown"],
    ["xyzzy plugh", "unknown"],
    ["", "unknown"],
    ["   ", "unknown"],
  ];
  for (const [text, intent] of cases) {
    const parsed = parseOwnerChatIntent(text);
    assert.equal(parsed.intent, intent, `parseOwnerChatIntent(${JSON.stringify(text)})`);
    if (intent === "unknown") {
      assert.equal(parsed.reason, "unknown_intent");
    } else {
      assert.ok(parsed.matched, `matched token for ${JSON.stringify(text)}`);
    }
  }
  // Deterministic: same input, same output, no numeric confidence invented.
  assert.deepEqual(parseOwnerChatIntent("haan kar do"), parseOwnerChatIntent("  HAAN   kar do "));
  assert.ok(!("confidence" in parseOwnerChatIntent("haan kar do")));
  // Reject beats approve when both words appear ('nahi' must never
  // be read as a yes for a money action).
  assert.equal(parseOwnerChatIntent("nahi, haan mat karo").intent, "reject");
  // The order number is extracted, upper-cased, and carried.
  assert.equal(parseOwnerChatIntent("order ord-000123 dikhao").orderNumber, "ORD-000123");
  assert.equal(parseOwnerChatIntent("store SEEANS").name, "seeans");
  assert.equal(parseOwnerChatIntent("product Blue Widget").name, "blue widget");
});

test("owner-chat: posting stores owner + AI messages in order and derives the title from the first message", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "post");
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "help");
  assert.equal(result.intent, "help");
  assert.equal(result.ownerMessage.role, "owner");
  assert.equal(result.ownerMessage.text, "help");
  assert.equal(result.ownerMessage.intent, "help");
  assert.equal(result.aiMessage.role, "ai");
  assert.match(result.aiMessage.text, /I can help with/);
  assert.match(result.aiMessage.text, /Today's status/);
  assert.ok(!/[<>]/.test(result.aiMessage.text), "replies are plain text, no HTML");
  // Title derived from the first message.
  assert.equal(result.conversation.title, "help");
  const full = await asOrg(ctx.app, orgId, (c) => getConversation(c, orgId, conversation.id));
  assert.equal(full.messages.length, 2);
  assert.deepEqual(full.messages.map((m) => m.role), ["owner", "ai"]);
  assert.ok(full.messages[0].createdAt <= full.messages[1].createdAt, "messages ordered by created_at ASC");
  // listConversations shows the thread.
  const listed = await asOrg(ctx.app, orgId, (c) => listConversations(c, orgId));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, conversation.id);
  // Empty / over-long text is refused with a named error.
  await assert.rejects(
    post(orgId, conversation.id, "   "),
    (err) => err.code === "owner_chat_message_invalid",
  );
  await assert.rejects(
    post(orgId, conversation.id, "x".repeat(5001)),
    (err) => err.code === "owner_chat_message_invalid",
  );
  // Unknown conversation is a named error, not a silent new thread.
  await assert.rejects(
    post(orgId, randomUUID(), "help"),
    (err) => err.code === "owner_conversation_not_found",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => getConversation(c, orgId, randomUUID())),
    (err) => err.code === "owner_conversation_not_found",
  );
});

test("owner-chat: status_today returns exact seeded paid-order counts and totals per currency", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "status");
  await seedPaidOrders(orgId, store.id);
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "aaj ke orders kya hain");
  assert.equal(result.intent, "status_today");
  assert.match(result.aiMessage.text, /2 paid orders/);
  assert.match(result.aiMessage.text, /\$64\.98 USD/);
  // Zero orders is an honest zero with the date, never invented.
  const emptyOrg = randomUUID();
  await seedOrg(emptyOrg, "status-empty");
  const emptyConv = await newConversation(emptyOrg);
  const empty = await post(emptyOrg, emptyConv.id, "today's sales");
  assert.equal(empty.intent, "status_today");
  assert.match(empty.aiMessage.text, /No orders yet today/);
  const { rows: [today] } = await ctx.app.query("SELECT CURRENT_DATE::text AS d");
  assert.ok(empty.aiMessage.text.includes(today.d), "the zero reply carries the real date");
});

test("owner-chat: list_suggestions lists open opportunities and pending approvals, honest when empty", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "suggest");
  const conversation = await newConversation(orgId);
  const empty = await post(orgId, conversation.id, "koi suggestion batao");
  assert.equal(empty.intent, "list_suggestions");
  assert.equal(empty.aiMessage.text, "No pending suggestions.");
  // One open opportunity + one pending approval are both listed.
  let opportunity;
  await asOrg(ctx.app, orgId, async (c) => {
    opportunity = await createOpportunity(c, orgId, { source: "chat_test", title: "Price drop idea" });
    await requestApproval(c, orgId, { action: "chat_approve_plan", risk: "high", summary: "Approve the price drop idea." });
  });
  const listed = await post(orgId, conversation.id, "suggestion batao");
  assert.match(listed.aiMessage.text, new RegExp(opportunity.id));
  assert.match(listed.aiMessage.text, /Price drop idea/);
  assert.match(listed.aiMessage.text, /Pending approvals:/);
  assert.match(listed.aiMessage.text, /chat_approve_plan/);
  assert.match(listed.aiMessage.text, /Approve the price drop idea/);
});

test("owner-chat: lookups answer from real rows and say so honestly when not found", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "findme");
  const first = await seedPaidOrders(orgId, store.id);
  await seedProduct(orgId, store.id, "Blue Widget");
  const conversation = await newConversation(orgId);
  const order = await post(orgId, conversation.id, `order ${first.orderNumber} dikhao`);
  assert.equal(order.intent, "lookup_order");
  assert.match(order.aiMessage.text, new RegExp(first.orderNumber));
  assert.match(order.aiMessage.text, /status paid/);
  assert.match(order.aiMessage.text, /\$39\.98 USD/);
  const missingOrder = await post(orgId, conversation.id, "order ORD-999999 dikhao");
  assert.match(missingOrder.aiMessage.text, /Order ORD-999999 not found/);
  const storeFound = await post(orgId, conversation.id, "store findme");
  assert.equal(storeFound.intent, "lookup_store");
  assert.match(storeFound.aiMessage.text, /Store: findme Store/);
  const storeMissing = await post(orgId, conversation.id, "store Zanzibar");
  assert.match(storeMissing.aiMessage.text, /No store named "zanzibar" found/);
  const productFound = await post(orgId, conversation.id, "product Blue Widget");
  assert.equal(productFound.intent, "lookup_product");
  assert.match(productFound.aiMessage.text, /Product: Blue Widget/);
  const productMissing = await post(orgId, conversation.id, "product Zanzibar");
  assert.match(productMissing.aiMessage.text, /No product named "zanzibar" found/);
  // create_store never creates a store — it points at the wizard.
  const create = await post(orgId, conversation.id, "nayi dukaan banao");
  assert.equal(create.intent, "create_store");
  assert.match(create.aiMessage.text, /\/admin\/stores\/new/);
  const stores = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM stores WHERE org_id = $1", [orgId]);
    return rows[0].n;
  });
  assert.equal(stores, 1, "the chat created no store");
});

test("owner-chat: unknown intent takes no action and names what the chat can do", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "unknown");
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "hello duniya");
  assert.equal(result.intent, "unknown");
  assert.match(result.aiMessage.text, /didn't understand/);
  assert.match(result.aiMessage.text, /took no action/);
  assert.match(result.aiMessage.text, /check today's status/);
  const counts = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1", [orgId]);
    const { rows: [p] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_action_plans WHERE org_id = $1", [orgId]);
    return { approvals: a.n, plans: p.n };
  });
  assert.deepEqual(counts, { approvals: 0, plans: 0 });
});

test("owner-chat: approve with 0 pending approves nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "approve-none");
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "haan kar do");
  assert.equal(result.intent, "approve");
  assert.match(result.aiMessage.text, /No pending approvals/);
  assert.match(result.aiMessage.text, /Nothing was approved/);
  assert.equal(result.executed, false, "nothing executed — the explicit flag says so");
  const approvals = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1", [orgId]);
    return rows[0].n;
  });
  assert.equal(approvals, 0, "no approval row is written when there is nothing to approve");
});

test("owner-chat: approve with >1 pending refuses and lists them by id", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "approve-many");
  let first;
  let second;
  await asOrg(ctx.app, orgId, async (c) => {
    first = await requestApproval(c, orgId, { action: "action_one", risk: "high", summary: "First pending thing." });
    second = await requestApproval(c, orgId, { action: "action_two", risk: "high", summary: "Second pending thing." });
  });
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "haan");
  assert.match(result.aiMessage.text, /more than one pending approval/);
  assert.match(result.aiMessage.text, /approved nothing/);
  assert.equal(result.executed, false, "nothing executed — the explicit flag says so");
  assert.match(result.aiMessage.text, new RegExp(first.id));
  assert.match(result.aiMessage.text, new RegExp(second.id));
  assert.match(result.aiMessage.text, /First pending thing/);
  assert.match(result.aiMessage.text, /Second pending thing/);
  const pending = await asOrg(ctx.app, orgId, (c) => listPendingApprovals(c, orgId));
  assert.equal(pending.length, 2, "both approvals are still pending");
});

test("owner-chat: suggestion -> approve -> execute -> Done round trip over real rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "roundtrip");
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  let plan;
  await asOrg(ctx.app, orgId, async (c) => {
    const opportunity = await createOpportunity(c, orgId, { source: "chat_test", title: "Send a test alert" });
    plan = await createActionPlan(c, orgId, {
      opportunityId: opportunity.id,
      steps: [{ kind: "create_alert", payload: { trigger: "chat_test", message: "Chat approved alert" } }],
    });
    await requestApproval(c, orgId, {
      action: "chat_approve_plan", risk: "high",
      summary: `Approve plan ${plan.id} (create alert).`,
    });
  });
  const conversation = await newConversation(orgId);
  const suggestions = await post(orgId, conversation.id, "koi suggestion batao");
  assert.match(suggestions.aiMessage.text, /Send a test alert/);
  const result = await post(orgId, conversation.id, "haan kar do");
  assert.equal(result.intent, "approve");
  assert.match(result.aiMessage.text, /^Done — plan /);
  assert.match(result.aiMessage.text, /create_alert \(alert_created\)/);
  assert.equal(result.executed, true, "the explicit executed flag is true — the plan really ran");
  assert.equal(result.aiMessage.actionPlanId, plan.id, "the reply links the executed plan");
  assert.ok(result.aiMessage.approvalId, "the reply links the decided approval");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Chat approved alert'", [orgId]);
    const { rows: [ap] } = await c.query("SELECT status FROM ai_approvals WHERE org_id = $1 AND action = 'chat_approve_plan'", [orgId]);
    const { rows: [e] } = await c.query("SELECT state FROM ai_executions WHERE plan_id = $1", [plan.id]);
    return { planStatus: p.status, alerts: a.n, approvalStatus: ap.status, executionState: e.state };
  });
  assert.equal(checks.planStatus, "done");
  assert.equal(checks.alerts, 1, "the plan step really ran");
  assert.equal(checks.approvalStatus, "approved", "the yes went through the existing approval flow");
  assert.equal(checks.executionState, "succeeded");
  // Nothing pending any more: a second haan approves nothing.
  const again = await post(orgId, conversation.id, "haan");
  assert.match(again.aiMessage.text, /No pending approvals/);
});

test("owner-chat: money gate — a money step does NOT execute without its approval, and a chat nahi rejects it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "money-gate");
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  let plan;
  await asOrg(ctx.app, orgId, async (c) => {
    plan = await createActionPlan(c, orgId, {
      steps: [{ kind: "launch_ad", payload: { storeId: store.id, name: "Chat ad", dailyBudgetMinor: 1000, currency: "USD" } }],
    });
    await transitionPlan(c, orgId, plan.id, "approved");
  });
  // Direct executePlan refuses the money step: no approval exists yet.
  let first;
  await asOrg(ctx.app, orgId, async (c) => {
    first = await executePlan(c, orgId, { planId: plan.id });
  });
  assert.equal(first.status, "failed");
  assert.equal(first.results[0].error, "approval_required");
  const pending = await asOrg(ctx.app, orgId, (c) => listPendingApprovals(c, orgId));
  assert.equal(pending.length, 1, "executePlan raised the per-execution approval");
  assert.equal(pending[0].action, "launch_ad");
  // The chat 'nahi' rejects that pending approval — and runs nothing.
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "nahi mat karo");
  assert.equal(result.intent, "reject");
  assert.match(result.aiMessage.text, /Rejected —/);
  assert.match(result.aiMessage.text, /Nothing was executed/);
  assert.equal(result.executed, false, "the reject executed nothing — the explicit flag says so");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1", [orgId]);
    const { rows: [ap] } = await c.query("SELECT status FROM ai_approvals WHERE id = $1", [pending[0].id]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    return { campaigns: ca.n, approvalStatus: ap.status, planStatus: p.status };
  });
  assert.equal(checks.campaigns, 0, "no campaign was created");
  assert.equal(checks.approvalStatus, "rejected");
  assert.equal(checks.planStatus, "failed", "the refused plan stays failed");
});

test("owner-chat: money step executes exactly once after the chat haan decides its pending approval", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "money-yes");
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  let plan;
  await asOrg(ctx.app, orgId, async (c) => {
    plan = await createActionPlan(c, orgId, {
      steps: [{ kind: "launch_ad", payload: { storeId: store.id, name: "Chat approved ad", dailyBudgetMinor: 1000, currency: "USD" } }],
    });
    await transitionPlan(c, orgId, plan.id, "approved");
    const refused = await executePlan(c, orgId, { planId: plan.id });
    assert.equal(refused.status, "failed", "first run refuses at the money gate");
    assert.equal(refused.results[0].error, "approval_required");
  });
  const conversation = await newConversation(orgId);
  const result = await post(orgId, conversation.id, "haan kar do");
  assert.equal(result.intent, "approve");
  assert.match(result.aiMessage.text, /^Done — plan /);
  assert.match(result.aiMessage.text, /launch_ad \(campaign_created_paused\)/);
  assert.equal(result.executed, true, "the explicit executed flag is true — the money step really ran once");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1 AND status = 'paused'", [orgId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [e] } = await c.query("SELECT state FROM ai_executions WHERE plan_id = $1", [plan.id]);
    return { pausedCampaigns: ca.n, planStatus: p.status, executionState: e.state };
  });
  assert.equal(checks.pausedCampaigns, 1, "the campaign was created paused — it never spends on its own");
  assert.equal(checks.planStatus, "done");
  assert.equal(checks.executionState, "succeeded");
});

test("owner-chat: per-org isolation — another org sees no conversation, message, or approval", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedOrg(orgA, "iso-a");
  await seedOrg(orgB, "iso-b");
  const conversation = await newConversation(orgA);
  await post(orgA, conversation.id, "help");
  await asOrg(ctx.app, orgA, async (c) => {
    await requestApproval(c, orgA, { action: "private_action", risk: "high", summary: "Private to org A." });
  });
  const seenByB = await asOrg(ctx.app, orgB, (c) => listConversations(c, orgB));
  assert.deepEqual(seenByB, [], "org B lists none of org A's conversations");
  await assert.rejects(
    asOrg(ctx.app, orgB, (c) => getConversation(c, orgB, conversation.id)),
    (err) => err.code === "owner_conversation_not_found",
  );
  await assert.rejects(
    post(orgB, conversation.id, "help"),
    (err) => err.code === "owner_conversation_not_found",
  );
  const pendingB = await asOrg(ctx.app, orgB, (c) => listPendingApprovals(c, orgB));
  assert.deepEqual(pendingB, [], "org B sees none of org A's pending approvals");
  const countsB = await asOrg(ctx.app, orgB, async (c) => {
    const { rows: [m] } = await c.query("SELECT COUNT(*)::int AS n FROM owner_messages WHERE org_id = $1", [orgB]);
    return { messages: m.n };
  });
  assert.deepEqual(countsB, { messages: 0 });
});
