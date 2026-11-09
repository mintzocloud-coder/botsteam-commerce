// @botsteam-commerce/commerce-core — Voice AI tests (Wave 0068).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_voice_a node --test packages/commerce-core/src/voice.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { walkMachine, setPolicy, createActionPlan, listPendingApprovals, decideApproval } from "./ai-manager.mjs";
import {
  createVoiceSession,
  connectVoiceProvider,
  getVoiceProviderConfig,
  transcribeVoiceAudio,
  submitVoiceTranscript,
  parseVoiceIntent,
  answerVoiceStatus,
  speakableSuggestionText,
  getVoiceSuggestions,
  speakVoiceSuggestion,
  approveVoiceSuggestion,
  rejectVoiceSuggestion,
  speakVoiceReply,
} from "./voice.mjs";

const TABLES = ["voice_configs", "voice_sessions", "voice_turns", "voice_suggestions"];
const EXPECTED_COLUMNS = {
  voice_configs: ["id", "org_id", "kind", "provider", "status", "created_at", "updated_at"],
  voice_sessions: ["id", "org_id", "owner_id", "language", "status", "created_at", "updated_at"],
  voice_turns: ["id", "org_id", "session_id", "direction", "transcript", "transcript_reason", "audio_ref", "audio_status", "intent", "created_at", "conversation_id"],  // Wave 0071: FK to owner_conversations (0068-skipped, added by migration 0071)
  voice_suggestions: ["id", "org_id", "session_id", "plan_id", "speakable_text", "status", "created_at", "updated_at"],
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
    return { store };
  });
}

async function seedSession(orgId, language = "hi") {
  return asOrg(ctx.app, orgId, (c) => createVoiceSession(c, orgId, { language }));
}

async function sessionStatus(orgId, sessionId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM voice_sessions WHERE id = $1", [sessionId]);
    return row.status;
  });
}

async function seedPaidOrders(orgId, storeId) {
  // Two paid orders today (2 x 1999 + 1 x 2500 = 6498) and one
  // still-placed order (1 x 999) that must NOT be counted.
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brand.id, `voice-widget-${randomUUID().slice(0, 8)}`, "Voice Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `VOICE-1-${randomUUID().slice(0, 8)}`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const mkOrder = async (qty, unitPrice, status, n) => {
      const { rows: [cart] } = await c.query(
        "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
        [storeId, createHash("sha256").update(`voice-cart-${n}-${randomUUID()}`).digest("hex")],
      );
      const { rows: [checkout] } = await c.query(
        "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
        [cart.id],
      );
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency) VALUES ($1, $2, $3, 'placed', 'USD') RETURNING id",
        [storeId, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`],
      );
      await c.query(
        "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
        [order.id, variant.id, quote.id, qty, unitPrice],
      );
      if (status !== "placed") {
        await c.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, order.id]);
      }
      return order.id;
    };
    await mkOrder(2, 1999, "paid", 1);
    await mkOrder(1, 2500, "paid", 2);
    await mkOrder(1, 999, "placed", 3);
  });
}

async function seedAnsweredSessionWithSuggestion(orgId, planSteps) {
  // Session -> answered via a suggest transcript, then the plan is
  // spoken: session awaiting_approval, suggestion 'spoken'.
  const session = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
  });
  let plan;
  await asOrg(ctx.app, orgId, async (c) => {
    plan = await createActionPlan(c, orgId, { steps: planSteps });
  });
  await asOrg(ctx.app, orgId, async (c) => {
    await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "koi suggestion batao" });
  });
  let spoken;
  await asOrg(ctx.app, orgId, async (c) => {
    spoken = await speakVoiceSuggestion(c, orgId, { sessionId: session.id, planId: plan.id });
  });
  return { session, plan, spoken };
}

test("voice: migration 0068 creates all 4 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 4, "all 4 wave-0068 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 4);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 4, "org_isolation policy on every table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "735 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const byEntity = await ctx.app.query(
    "SELECT COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('voice_sessions', 'voice_suggestions')",
  );
  assert.equal(byEntity.rows[0].n, 17, "13 voice_sessions + 4 voice_suggestions");
});

test("voice: session machine walks the legal chain and rejects illegal jumps", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "machine");
  const session = await seedSession(orgId);
  assert.equal(session.status, "created");
  assert.equal(session.language, "hi");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      walkMachine(c, "voice_sessions", "voice_sessions", session.id, "answered"),
      (err) => err.code === "invalid_transition",
      "created cannot jump straight to answered",
    );
    await assert.rejects(
      walkMachine(c, "voice_sessions", "voice_sessions", session.id, "executed"),
      (err) => err.code === "invalid_transition",
    );
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "listening");
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "transcribed");
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "answered");
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "awaiting_approval");
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "approved");
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "executed");
  });
  assert.equal(await sessionStatus(orgId, session.id), "executed");
  // A fresh session can be cancelled from created.
  const second = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    await walkMachine(c, "voice_sessions", "voice_sessions", second.id, "cancelled");
  });
  assert.equal(await sessionStatus(orgId, second.id), "cancelled");
  // Unknown language is refused at creation.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => createVoiceSession(c, orgId, { language: "fr" })),
    (err) => err.code === "voice_language_unknown",
  );
});

test("voice: provider is fail-closed — unknown provider, no config, bad mime, bad audio ref", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "provider");
  const session = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "listening");
  });
  // No STT/TTS configured yet.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => transcribeVoiceAudio(c, orgId, { sessionId: session.id, audioRef: "voice://test/r1", mimeType: "audio/webm" })),
    (err) => err.code === "voice_stt_not_configured",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => speakVoiceReply(c, orgId, { sessionId: session.id, text: "Namaste" })),
    (err) => err.code === "voice_tts_not_configured",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => connectVoiceProvider(c, orgId, { kind: "stt", provider: "openai" })),
    (err) => err.code === "voice_provider_unknown",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => connectVoiceProvider(c, orgId, { kind: "tts", provider: "openai" })),
    (err) => err.code === "voice_provider_unknown",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => connectVoiceProvider(c, orgId, { kind: "asr", provider: "test" })),
    (err) => err.code === "voice_kind_unknown",
  );
  // No config exists yet.
  const none = await asOrg(ctx.app, orgId, (c) => getVoiceProviderConfig(c, orgId, "stt"));
  assert.equal(none, null);
  // Connect test STT: mime + audio-ref validation now applies.
  await asOrg(ctx.app, orgId, async (c) => {
    const connected = await connectVoiceProvider(c, orgId, { kind: "stt", provider: "test" });
    assert.equal(connected.status, "active");
    assert.equal(connected.provider, "test");
    await assert.rejects(
      transcribeVoiceAudio(c, orgId, { sessionId: session.id, audioRef: "voice://test/r1", mimeType: "audio/flac" }),
      (err) => err.code === "voice_audio_type_unsupported",
    );
    await assert.rejects(
      transcribeVoiceAudio(c, orgId, { sessionId: session.id, audioRef: "   ", mimeType: "audio/webm" }),
      (err) => err.code === "voice_audio_ref_invalid",
    );
    await assert.rejects(
      transcribeVoiceAudio(c, orgId, { sessionId: session.id, audioRef: "x".repeat(501), mimeType: "audio/webm" }),
      (err) => err.code === "voice_audio_ref_invalid",
    );
  });
  // Re-connect keeps one row.
  await asOrg(ctx.app, orgId, async (c) => {
    await connectVoiceProvider(c, orgId, { kind: "stt", provider: "test" });
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM voice_configs WHERE org_id = $1 AND kind = 'stt'", [orgId]);
    assert.equal(rows[0].n, 1, "re-connect updates, never duplicates");
  });
});

test("voice: test provider records a turn with NO transcript and NO audio — never a fake one", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "test-provider");
  const session = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    await connectVoiceProvider(c, orgId, { kind: "stt", provider: "test" });
    await walkMachine(c, "voice_sessions", "voice_sessions", session.id, "listening");
    const { turn, session: moved } = await transcribeVoiceAudio(c, orgId, { sessionId: session.id, audioRef: "voice://test/rec-1", mimeType: "audio/webm" });
    assert.equal(turn.transcript, null, "test provider transcribes nothing");
    assert.equal(turn.transcriptReason, "test_provider_no_transcription");
    assert.equal(turn.audioRef, "voice://test/rec-1", "only the caller's reference is stored");
    assert.equal(turn.audioStatus, "test_provider_no_audio");
    assert.equal(moved.status, "transcribed");
  });
  assert.equal(await sessionStatus(orgId, session.id), "transcribed");
  // Every turn for the session has a NULL transcript: nothing faked.
  const turns = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT transcript, audio_status AS \"audioStatus\" FROM voice_turns WHERE session_id = $1", [session.id]);
    return rows;
  });
  assert.equal(turns.length, 1);
  assert.ok(turns.every((t) => t.transcript === null));
  assert.ok(turns.every((t) => t.audioStatus === "test_provider_no_audio"));
  // A session that never listened cannot be transcribed.
  const fresh = await seedSession(orgId);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => transcribeVoiceAudio(c, orgId, { sessionId: fresh.id, audioRef: "voice://test/r2", mimeType: "audio/webm" })),
    (err) => err.code === "invalid_transition",
  );
});

test("voice: intent parsing covers Roman Hindi, Devanagari, English and unknown input", { skip: !hasDb && skipReason }, async () => {
  const cases = [
    ["haan kar do", "approve"],
    ["HAAN", "approve"],
    ["theek hai", "approve"],
    ["yes, kar do", "approve"],
    ["हाँ कर दो", "approve"],
    ["ठीक है", "approve"],
    ["ok", "approve"],
    ["nahi", "reject"],
    ["nahi mat karo", "reject"],
    ["no", "reject"],
    ["नहीं", "reject"],
    ["मत करो", "reject"],
    ["aaj ka status batao", "status"],
    ["आज कितने ऑर्डर आए", "status"],
    ["kitne orders aaye", "status"],
    ["bikri kaisi hai", "status"],
    ["aaj sale kitne hue", "status"],
    ["suggestion batao", "suggest"],
    ["koi sujhav do", "suggest"],
    ["batao kya karu", "suggest"],
    ["सलाह दो", "suggest"],
    ["सुझाव बताओ", "suggest"],
    ["hello duniya", "unknown"],
    ["xyzzy plugh", "unknown"],
    ["", "unknown"],
    ["   ", "unknown"],
  ];
  for (const [text, intent] of cases) {
    const parsed = parseVoiceIntent(text);
    assert.equal(parsed.intent, intent, `parseVoiceIntent(${JSON.stringify(text)})`);
    if (intent === "unknown") {
      assert.equal(parsed.reason, "unknown_intent");
    } else {
      assert.ok(parsed.matched, `matched token for ${JSON.stringify(text)}`);
    }
  }
  // Deterministic: same input, same output, no numeric confidence invented.
  assert.deepEqual(parseVoiceIntent("haan kar do"), parseVoiceIntent("  HAAN   kar do "));
  assert.ok(!("confidence" in parseVoiceIntent("haan kar do")));
});

test("voice: submitVoiceTranscript end-to-end — status intent returns exact seeded order counts and totals", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "status-e2e");
  await seedPaidOrders(orgId, store.id);
  const session = await seedSession(orgId);
  let result;
  await asOrg(ctx.app, orgId, async (c) => {
    result = await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "aaj ka status batao" });
  });
  assert.equal(result.intent, "status");
  assert.equal(result.session.status, "answered");
  assert.match(result.replyText, /2 paid order/);
  assert.match(result.replyText, /\$64\.98/);
  // In + out turns, with the real transcript stored, no audio.
  const turns = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT direction, transcript, audio_status AS \"audioStatus\", intent FROM voice_turns WHERE session_id = $1 ORDER BY created_at", [session.id]);
    return rows;
  });
  assert.equal(turns.length, 2);
  assert.equal(turns[0].direction, "in");
  assert.equal(turns[0].transcript, "aaj ka status batao");
  assert.equal(turns[0].audioStatus, "text_input_no_audio");
  assert.equal(turns[0].intent, "status");
  assert.equal(turns[1].direction, "out");
  assert.equal(turns[1].transcript, result.replyText);
  // Direct status answer agrees with the seeded rows.
  const status = await asOrg(ctx.app, orgId, (c) => answerVoiceStatus(c, orgId, {}));
  assert.deepEqual(
    { ordersToday: status.ordersToday, salesTodayMinor: status.salesTodayMinor, currency: status.currency },
    { ordersToday: 2, salesTodayMinor: 6498, currency: "USD" },
  );
  // A second submit on the same (answered) session is refused.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "aaj ka status" })),
    (err) => err.code === "invalid_transition",
  );
  // Empty / over-long transcripts are refused.
  const fresh = await seedSession(orgId);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => submitVoiceTranscript(c, orgId, { sessionId: fresh.id, transcript: "   " })),
    (err) => err.code === "voice_transcript_invalid",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => submitVoiceTranscript(c, orgId, { sessionId: fresh.id, transcript: "x".repeat(5001) })),
    (err) => err.code === "voice_transcript_invalid",
  );
});

test("voice: answerVoiceStatus with no store is an honest zero, never invented", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "no-store", "No Store Org"]);
  });
  const status = await asOrg(ctx.app, orgId, (c) => answerVoiceStatus(c, orgId, {}));
  assert.deepEqual(
    { ordersToday: status.ordersToday, salesTodayMinor: status.salesTodayMinor, currency: status.currency, reason: status.reason },
    { ordersToday: 0, salesTodayMinor: 0, currency: null, reason: "no_store" },
  );
  // A store with no paid orders today is a measured zero.
  const orgWithStore = randomUUID();
  const { store } = await seedOrg(orgWithStore, "empty-store");
  void store;
  const empty = await asOrg(ctx.app, orgWithStore, (c) => answerVoiceStatus(c, orgWithStore, {}));
  assert.equal(empty.ordersToday, 0);
  assert.equal(empty.salesTodayMinor, 0);
  assert.equal(empty.currency, "USD");
  assert.match(empty.replyText, /koi paid order nahi/);
});

test("voice: speakableSuggestionText renders the plan honestly, money steps flagged", { skip: !hasDb && skipReason }, async () => {
  const plain = speakableSuggestionText({ id: "11111111-1111-1111-1111-111111111111", steps: [{ kind: "create_alert", payload: {} }] });
  assert.equal(plain, "Plan: plan 11111111-1111-1111-1111-111111111111. Steps: 1.");
  const titled = speakableSuggestionText({ id: "x", title: "Price drop", steps: [{ kind: "create_alert", payload: {} }, { kind: "pause_ad_campaign", payload: {} }] });
  assert.equal(titled, "Plan: Price drop. Steps: 2.");
  for (const moneyKind of ["set_price", "launch_ad", "place_supplier_order"]) {
    const text = speakableSuggestionText({ id: "x", title: "Money plan", steps: [{ kind: moneyKind, payload: {} }] });
    assert.match(text, /paise wala kaam hai — approval chahiye/);
  }
  const noSteps = speakableSuggestionText({ id: "x", title: "Empty", steps: [] });
  assert.equal(noSteps, "Plan: Empty. Steps: 0.");
});

test("voice: suggest flow — pending suggestion text is spoken back, none when empty", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "suggest");
  // No pending suggestion yet.
  const first = await seedSession(orgId);
  let reply;
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: first.id, transcript: "koi suggestion batao" });
  });
  assert.equal(reply.intent, "suggest");
  assert.match(reply.replyText, /koi suggestion nahi/);
  // Speak a real plan's suggestion, then a fresh session hears it.
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Voice suggestion" } },
  ]);
  assert.ok(spoken.speakableText.startsWith("Plan: plan "));
  assert.match(spoken.speakableText, /Steps: 1\./);
  assert.equal(await sessionStatus(orgId, session.id), "awaiting_approval");
  const pending = await asOrg(ctx.app, orgId, (c) => getVoiceSuggestions(c, orgId));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].planId, plan.id);
  assert.equal(pending[0].speakableText, spoken.speakableText);
  const second = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: second.id, transcript: "suggestion batao" });
  });
  assert.equal(reply.intent, "suggest");
  assert.equal(reply.replyText, spoken.speakableText, "the top pending plan's speakable text is the reply");
  // Speaking from a session that is not 'answered' is refused.
  const wrong = await seedSession(orgId);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => speakVoiceSuggestion(c, orgId, { sessionId: wrong.id, planId: plan.id })),
    (err) => err.code === "invalid_transition",
  );
});

test("voice: speak -> approve -> executePlan runs a real non-money plan step", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "approve-exec");
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Voice approved alert" } },
  ]);
  let result;
  await asOrg(ctx.app, orgId, async (c) => {
    result = await approveVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId });
  });
  assert.equal(result.executed, true);
  assert.equal(result.status, "done");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [e] } = await c.query("SELECT state FROM ai_executions WHERE plan_id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1 AND message = 'Voice approved alert'", [orgId]);
    const { rows: [ap] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1 AND action = 'voice_approve_plan' AND status = 'approved'", [orgId]);
    return { planStatus: p.status, suggestionStatus: s.status, executionState: e.state, alerts: a.n, voiceApprovals: ap.n };
  });
  assert.equal(checks.planStatus, "done", "executePlan ran the plan to done");
  assert.equal(checks.suggestionStatus, "executed");
  assert.equal(checks.executionState, "succeeded", "the create_alert step really ran");
  assert.equal(checks.alerts, 1, "exactly one alert was created");
  assert.equal(checks.voiceApprovals, 1, "the voice yes went through the existing approval flow");
  assert.equal(await sessionStatus(orgId, session.id), "executed");
  // Nothing pending any more.
  const pending = await asOrg(ctx.app, orgId, (c) => getVoiceSuggestions(c, orgId));
  assert.deepEqual(pending, []);
  // Approving again is refused: the suggestion is no longer spoken.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => approveVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId })),
    (err) => err.code === "voice_no_pending_suggestion",
  );
});

test("voice: approve by voice in a fresh session executes the pending suggestion", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "approve-fresh");
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Fresh-session approval" } },
  ]);
  const approver = await seedSession(orgId);
  let reply;
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: approver.id, transcript: "haan kar do" });
  });
  assert.equal(reply.intent, "approve");
  assert.match(reply.replyText, /Ho gaya/);
  assert.equal(reply.session.status, "answered", "the approving session ends answered");
  assert.equal(await sessionStatus(orgId, session.id), "executed", "the suggestion's own session walked to executed");
  const { rows: [p] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]));
  assert.equal(p.status, "done");
  void spoken;
});

test("voice: reject by voice rejects the suggestion and the session, and runs nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "reject");
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Must not run" } },
  ]);
  const rejecter = await seedSession(orgId);
  let reply;
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: rejecter.id, transcript: "nahi mat karo" });
  });
  assert.equal(reply.intent, "reject");
  assert.match(reply.replyText, /reject kar diya/);
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    return { suggestionStatus: s.status, planStatus: p.status, alerts: a.n };
  });
  assert.equal(checks.suggestionStatus, "rejected");
  assert.equal(checks.planStatus, "draft", "a rejected plan stays a draft");
  assert.equal(checks.alerts, 0, "nothing executed");
  assert.equal(await sessionStatus(orgId, session.id), "rejected");
  // Rejecting again is refused.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => rejectVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId })),
    (err) => err.code === "voice_no_pending_suggestion",
  );
});

test("voice: approve with no pending suggestion approves nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "approve-none");
  const session = await seedSession(orgId);
  let reply;
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "haan" });
  });
  assert.equal(reply.intent, "approve");
  assert.match(reply.replyText, /koi pending suggestion nahi/);
  const approvals = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1", [orgId]);
    return rows[0].n;
  });
  assert.equal(approvals, 0, "no approval row is written when there is nothing to approve");
});

test("voice: unknown intent takes no action", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "unknown");
  const session = await seedSession(orgId);
  let reply;
  await asOrg(ctx.app, orgId, async (c) => {
    reply = await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "hello duniya" });
  });
  assert.equal(reply.intent, "unknown");
  assert.match(reply.replyText, /Samajh nahi aaya/);
  assert.match(reply.replyText, /koi action nahi liya/);
  const counts = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_approvals WHERE org_id = $1", [orgId]);
    const { rows: [s] } = await c.query("SELECT COUNT(*)::int AS n FROM voice_suggestions WHERE org_id = $1", [orgId]);
    return { approvals: a.n, suggestions: s.n };
  });
  assert.equal(counts.approvals, 0);
  assert.equal(counts.suggestions, 0);
});

test("voice: money gate — a set-price-style money step under supervised autonomy does NOT execute on a voice yes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "money-gate");
  // A launch_ad step is a money step; under supervised_autonomy it
  // needs its own per-execution approval, which a voice yes alone
  // does not grant.
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "launch_ad", payload: { storeId: store.id, name: "Voice ad", dailyBudgetMinor: 1000, currency: "USD" } },
  ]);
  let first;
  await asOrg(ctx.app, orgId, async (c) => {
    first = await approveVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId });
  });
  assert.equal(first.executed, false);
  assert.equal(first.error, "approval_required");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [p] } = await c.query("SELECT status FROM ai_action_plans WHERE id = $1", [plan.id]);
    const { rows: ex } = await c.query("SELECT state FROM ai_executions WHERE plan_id = $1", [plan.id]);
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1", [orgId]);
    const pending = await listPendingApprovals(c, orgId);
    return { suggestionStatus: s.status, planStatus: p.status, executionStates: ex.map((r) => r.state), campaigns: ca.n, pending };
  });
  assert.equal(checks.suggestionStatus, "spoken", "the suggestion stays spoken");
  assert.equal(checks.planStatus, "failed", "executePlan failed the plan at the money step");
  assert.deepEqual(checks.executionStates, ["failed"], "no execution row succeeded");
  assert.equal(checks.campaigns, 0, "no campaign was created");
  assert.equal(checks.pending.length, 1, "executePlan raised the per-execution approval");
  assert.equal(checks.pending[0].action, "launch_ad");
  assert.equal(await sessionStatus(orgId, session.id), "awaiting_approval");
  // The proper path: the owner decides THAT pending approval, then
  // the voice yes runs the plan — the money step executes once.
  let second;
  await asOrg(ctx.app, orgId, async (c) => {
    await decideApproval(c, orgId, checks.pending[0].id, "approved");
    second = await approveVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId });
  });
  assert.equal(second.executed, true);
  assert.equal(second.status, "done");
  const after = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ca] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1 AND status = 'paused'", [orgId]);
    const { rows: [e] } = await c.query("SELECT state FROM ai_executions WHERE plan_id = $1", [plan.id]);
    return { pausedCampaigns: ca.n, executionState: e.state };
  });
  assert.equal(after.pausedCampaigns, 1, "the campaign was created paused — it never spends on its own");
  assert.equal(after.executionState, "succeeded");
  assert.equal(await sessionStatus(orgId, session.id), "executed");
});

test("voice: observe_only policy refuses everything, suggestion stays spoken", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "observe-only");
  const { session, plan, spoken } = await seedAnsweredSessionWithSuggestion(orgId, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Must not run under observe_only" } },
  ]);
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "observe_only" });
  });
  let result;
  await asOrg(ctx.app, orgId, async (c) => {
    result = await approveVoiceSuggestion(c, orgId, { suggestionId: spoken.suggestionId });
  });
  assert.equal(result.executed, false);
  assert.equal(result.error, "ai_observe_only");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [s] } = await c.query("SELECT status FROM voice_suggestions WHERE id = $1", [spoken.suggestionId]);
    const { rows: [a] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    const { rows: [e] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_executions WHERE plan_id = $1", [plan.id]);
    return { suggestionStatus: s.status, alerts: a.n, executions: e.n };
  });
  assert.equal(checks.suggestionStatus, "spoken");
  assert.equal(checks.alerts, 0);
  assert.equal(checks.executions, 0, "executePlan refused before creating any execution");
  assert.equal(await sessionStatus(orgId, session.id), "awaiting_approval");
});

test("voice: TTS side records the reply text and no fake audio", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tts");
  const session = await seedSession(orgId);
  await asOrg(ctx.app, orgId, async (c) => {
    await connectVoiceProvider(c, orgId, { kind: "tts", provider: "test" });
    const res = await speakVoiceReply(c, orgId, { sessionId: session.id, text: "Aaj 2 paid order aaye." });
    assert.equal(res.audioStatus, "test_provider_no_audio");
    const { rows: [turn] } = await c.query(
      "SELECT direction, transcript, audio_status AS \"audioStatus\" FROM voice_turns WHERE session_id = $1 ORDER BY created_at DESC LIMIT 1",
      [session.id],
    );
    assert.equal(turn.direction, "out");
    assert.equal(turn.transcript, "Aaj 2 paid order aaye.");
    assert.equal(turn.audioStatus, "test_provider_no_audio");
    await assert.rejects(
      speakVoiceReply(c, orgId, { sessionId: session.id, text: "   " }),
      (err) => err.code === "voice_reply_text_invalid",
    );
  });
});

test("voice: RLS isolation — another org sees no voice rows", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedOrg(orgA, "rls-a");
  await seedOrg(orgB, "rls-b");
  const { spoken } = await seedAnsweredSessionWithSuggestion(orgA, [
    { kind: "create_alert", payload: { trigger: "voice_test", message: "Private suggestion" } },
  ]);
  void spoken;
  const seenByB = await asOrg(ctx.app, orgB, (c) => getVoiceSuggestions(c, orgB));
  assert.deepEqual(seenByB, [], "org B sees none of org A's spoken suggestions");
  const countsB = await asOrg(ctx.app, orgB, async (c) => {
    const { rows: [s] } = await c.query("SELECT COUNT(*)::int AS n FROM voice_sessions WHERE org_id = $1", [orgB]);
    const { rows: [t] } = await c.query("SELECT COUNT(*)::int AS n FROM voice_turns WHERE org_id = $1", [orgB]);
    return { sessions: s.n, turns: t.n };
  });
  assert.deepEqual(countsB, { sessions: 0, turns: 0 });
  const seenByA = await asOrg(ctx.app, orgA, (c) => getVoiceSuggestions(c, orgA));
  assert.equal(seenByA.length, 1);
});
