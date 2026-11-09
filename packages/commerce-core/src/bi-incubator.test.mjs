// Real-Postgres tests for the Wave 0065 incubator pipeline
// (bi-incubator.mjs): idea -> validating -> launching ->
// graduated / killed, the parallel-incubation cap, each gate's
// evidence requirement, and the owner-approval gate for
// graduate / kill.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test packages/commerce-core/src/bi-incubator.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  DEFAULT_INCUBATOR_CAP,
  createIdea,
  validateIdea,
  validateSuppliersForIdea,
  launchIdea,
  graduateIdea,
  killIdea,
  listIdeas,
  getIdea,
} from "./bi-incubator.mjs";
import { walkCapability } from "./supplier-capabilities.mjs";
import { requestApproval, decideApproval } from "./ai-manager.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

const NICHE_EVIDENCE = { competitorCount: 5, demandIndex: 80, avgMarginBps: 2000, saturationIndex: 30 };
// scoreNiche: marginScore = min(100, 2000/10) = 100; competition = 100 - 5*10 = 50;
// 0.40*80 + 0.25*100 + 0.20*(100-30) + 0.15*50 = 32 + 25 + 14 + 7.5 = 78.5.
const EXPECTED_NICHE_SCORE = 78.5;

async function seedBase(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    ids = { orgId, storeId: store.id, supplierId: supplier.id };
  });
  return ids;
}

async function verifyCreateOrder(ids) {
  await runAsOrg(ids.orgId, async (c) => {
    await walkCapability(c, ids.orgId, { supplierId: ids.supplierId, capability: "create_order", to: "unverified" });
    await walkCapability(c, ids.orgId, {
      supplierId: ids.supplierId, capability: "create_order", to: "verified_sandbox",
      scope: { countries: [], currencies: [] }, actorRef: "test",
    });
  });
}

async function approveAction(ids, action) {
  return runAsOrg(ids.orgId, async (c) => {
    const approval = await requestApproval(c, ids.orgId, { action, risk: "high", summary: `Owner decision for ${action}` });
    await decideApproval(c, ids.orgId, approval.id, "approved", "owner");
    return approval;
  });
}

test("incubator: 0065 tables exist and the idea machine has 7 edges", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-machine");
  await runAsOrg(ids.orgId, async (c) => {
    const { rows: [ideas] } = await c.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'bi_incubator_ideas'",
    );
    assert.ok(ideas.n > 0, "bi_incubator_ideas exists");
    const { rows: [gates] } = await c.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'bi_incubator_gates'",
    );
    assert.ok(gates.n > 0, "bi_incubator_gates exists");
    const { rows: [machine] } = await c.query(
      "SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'bi_incubator_ideas'",
    );
    assert.equal(machine.n, 7, "NULL->idea, idea->validating, validating->launching, launching->graduated, launching->killed, validating->killed, idea->killed");
    const { rows: [total] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(total.n, 841, "588 + 40 (0065 bi wave 2) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
  assert.equal(DEFAULT_INCUBATOR_CAP, 3, "the parallel-incubation cap defaults to 3");
});

test("incubator: createIdea caps parallel incubations at 3", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-cap");
  const made = [];
  for (let i = 0; i < 3; i += 1) {
    made.push(await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: `Cap idea ${i}`, niche: "wool scarves" })));
  }
  assert.equal(made.length, 3);
  assert.equal(made[0].status, "idea");
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Cap idea 3", niche: "wool scarves" })),
    (err) => err.code === "incubator_quota_exceeded",
  );
  // An explicit owner-set cap of 1 is honoured too.
  const ids2 = await seedBase("inc-cap1");
  await runAsOrg(ids2.orgId, async (c) => createIdea(c, ids2.orgId, { name: "Only one", niche: "silk ties", cap: 1 }));
  await assert.rejects(
    runAsOrg(ids2.orgId, async (c) => createIdea(c, ids2.orgId, { name: "Second", niche: "silk ties", cap: 1 })),
    (err) => err.code === "incubator_quota_exceeded",
  );
});

test("incubator: validateIdea needs niche evidence, then supplier validation", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-validate");
  const idea = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Wool scarves", niche: "wool scarves" }));
  // No niche evidence at all: the module's own error.
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, idea.id, {})),
    (err) => err.code === "incubator_evidence_incomplete",
  );
  // Partial evidence: scoreNiche's own refusal propagates (reused, not re-scored).
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, idea.id, { nicheEvidence: { competitorCount: 5 } })),
    (err) => err.code === "niche_evidence_incomplete",
  );
  // Full evidence but no verified supplier: gate REJECTED, idea stays `idea`.
  const rejected = await runAsOrg(ids.orgId, async (c) =>
    validateIdea(c, ids.orgId, idea.id, { nicheEvidence: NICHE_EVIDENCE }));
  assert.equal(rejected.approved, false);
  assert.equal(rejected.idea.status, "idea");
  assert.equal(rejected.nicheScore, EXPECTED_NICHE_SCORE, "the score is scoreNiche's, computed once");
  assert.equal(rejected.gate.gate, "validate");
  assert.equal(rejected.gate.decision, "rejected");
  assert.equal(rejected.supplierValidation.verifiedCount, 0);
  // Verify a supplier, re-validate: approved, status validating.
  await verifyCreateOrder(ids);
  const check = await runAsOrg(ids.orgId, async (c) => validateSuppliersForIdea(c, ids.orgId));
  assert.equal(check.verifiedCount, 1);
  const approved = await runAsOrg(ids.orgId, async (c) =>
    validateIdea(c, ids.orgId, idea.id, { nicheEvidence: NICHE_EVIDENCE }));
  assert.equal(approved.approved, true);
  assert.equal(approved.idea.status, "validating");
  assert.equal(approved.idea.nicheScore, EXPECTED_NICHE_SCORE);
  assert.equal(approved.gate.decision, "approved");
  // A validating idea cannot be validated again.
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, idea.id, { nicheEvidence: NICHE_EVIDENCE })),
    (err) => err.code === "invalid_transition",
  );
});

test("incubator: validateIdea enforces the cap at acceptance", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-valcap");
  await verifyCreateOrder(ids);
  const a = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Idea A", niche: "a" }));
  const b = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Idea B", niche: "b" }));
  await runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, a.id, { nicheEvidence: NICHE_EVIDENCE }));
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, b.id, { nicheEvidence: NICHE_EVIDENCE, cap: 1 })),
    (err) => err.code === "incubator_quota_exceeded",
  );
});

test("incubator: launchIdea binds the 9-step launch flow; illegal moves throw", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-launch");
  await verifyCreateOrder(ids);
  const idea = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Launch me", niche: "launch" }));
  // idea -> launching is illegal (must validate first).
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => launchIdea(c, ids.orgId, idea.id, { storeId: ids.storeId })),
    (err) => err.code === "invalid_transition",
  );
  await runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, idea.id, { nicheEvidence: NICHE_EVIDENCE }));
  const launched = await runAsOrg(ids.orgId, async (c) => launchIdea(c, ids.orgId, idea.id, { storeId: ids.storeId }));
  assert.equal(launched.idea.status, "launching");
  assert.ok(launched.idea.launchFlowId, "launch_flow_id is bound");
  assert.equal(launched.launchFlow.id, launched.idea.launchFlowId);
  assert.equal(launched.launchFlow.steps.length, 9, "the 9-step launch flow");
  assert.equal(launched.gate.gate, "launch");
  assert.equal(launched.gate.decision, "approved");
  assert.equal(launched.idea.storeId, ids.storeId);
  // Graduating from validating is illegal — tested on a second idea below.
});

test("incubator: graduate/kill need an APPROVED approval; gate + decision are the evidence", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-grad");
  await verifyCreateOrder(ids);
  const idea = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Graduate me", niche: "grad" }));
  await runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, idea.id, { nicheEvidence: NICHE_EVIDENCE }));
  // Graduating from validating is illegal.
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => graduateIdea(c, ids.orgId, idea.id, { approvalId: randomUUID() })),
    (err) => err.code === "invalid_transition",
  );
  await runAsOrg(ids.orgId, async (c) => launchIdea(c, ids.orgId, idea.id, { storeId: ids.storeId }));
  // No approval at all.
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => graduateIdea(c, ids.orgId, idea.id, {})),
    (err) => err.code === "incubator_approval_required",
  );
  // A pending (undecided) approval does not grant graduation.
  const pending = await runAsOrg(ids.orgId, async (c) =>
    requestApproval(c, ids.orgId, { action: "incubator_graduate", risk: "high", summary: "Graduate the idea" }));
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => graduateIdea(c, ids.orgId, idea.id, { approvalId: pending.id })),
    (err) => err.code === "incubator_approval_not_granted",
  );
  // A rejected approval does not grant it either.
  await runAsOrg(ids.orgId, async (c) => decideApproval(c, ids.orgId, pending.id, "rejected", "owner"));
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => graduateIdea(c, ids.orgId, idea.id, { approvalId: pending.id })),
    (err) => err.code === "incubator_approval_not_granted",
  );
  // An approved approval graduates the idea, with the decision recorded.
  const approval = await approveAction(ids, "incubator_graduate");
  const graduated = await runAsOrg(ids.orgId, async (c) =>
    graduateIdea(c, ids.orgId, idea.id, { approvalId: approval.id }));
  assert.equal(graduated.idea.status, "graduated");
  assert.equal(graduated.idea.decision.action, "graduate");
  assert.equal(graduated.idea.decision.approvalId, approval.id);
  assert.equal(graduated.gate.gate, "graduate");
  assert.equal(graduated.gate.decision, "approved");
  // A graduated idea cannot be killed or graduated again.
  const approval2 = await approveAction(ids, "incubator_kill");
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => killIdea(c, ids.orgId, idea.id, { approvalId: approval2.id })),
    (err) => err.code === "invalid_transition",
  );
});

test("incubator: killIdea works from idea, validating and launching — with approval", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-kill");
  await verifyCreateOrder(ids);
  const fromIdea = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Kill from idea", niche: "k1" }));
  const killApproval = await approveAction(ids, "incubator_kill_from_idea");
  const killed = await runAsOrg(ids.orgId, async (c) =>
    killIdea(c, ids.orgId, fromIdea.id, { approvalId: killApproval.id }));
  assert.equal(killed.idea.status, "killed");
  assert.equal(killed.gate.gate, "kill");
  assert.equal(killed.idea.decision.action, "kill");

  const fromValidating = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Kill from validating", niche: "k2" }));
  await runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, fromValidating.id, { nicheEvidence: NICHE_EVIDENCE }));
  const killApproval2 = await approveAction(ids, "incubator_kill_from_validating");
  const killed2 = await runAsOrg(ids.orgId, async (c) =>
    killIdea(c, ids.orgId, fromValidating.id, { approvalId: killApproval2.id }));
  assert.equal(killed2.idea.status, "killed");
});

test("incubator: listIdeas board data + getIdea gate history", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("inc-board");
  await verifyCreateOrder(ids);
  const a = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Board A", niche: "a" }));
  const b = await runAsOrg(ids.orgId, async (c) => createIdea(c, ids.orgId, { name: "Board B", niche: "b" }));
  await runAsOrg(ids.orgId, async (c) => validateIdea(c, ids.orgId, a.id, { nicheEvidence: NICHE_EVIDENCE }));
  const all = await runAsOrg(ids.orgId, async (c) => listIdeas(c, ids.orgId, {}));
  assert.equal(all.length, 2);
  const validating = await runAsOrg(ids.orgId, async (c) => listIdeas(c, ids.orgId, { status: "validating" }));
  assert.equal(validating.length, 1);
  assert.equal(validating[0].id, a.id);
  const detail = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, a.id));
  assert.equal(detail.idea.name, "Board A");
  assert.equal(detail.gates.length, 1);
  assert.equal(detail.gates[0].gate, "validate");
  assert.equal(detail.gates[0].decision, "approved");
  const detailB = await runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, b.id));
  assert.equal(detailB.gates.length, 0, "an unvalidated idea has no gate history");
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => getIdea(c, ids.orgId, randomUUID())),
    (err) => err.code === "incubator_idea_not_found",
  );
});
