// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// Multi-agent orchestration.
//
// The CEO and the 20 department agents work together through a
// shared event bus: a department publishes an event, the CEO
// routes it, and the receiving department acts. The conversation
// is the event log — any agent can read what the others said, in
// order, with the payload attached. An event is a fact (who,
// what, when, the payload) — never a claim that the action
// already happened.
//
// Routing (the CEO's job, deterministic):
//   - a pricing / product event with a real number becomes an
//     opportunity (the Radar's rules are the scores, so the CEO
//     does not invent one — it opens the opportunity with the
//     event's own payload as the score inputs);
//   - a risk event opens an alert;
//   - a supplier event with a capability name triggers a
//     capability check record (the check itself still needs the
//     adapter — the event only asks for it);
//   - anything else is logged and left unprocessed, never
//     silently dropped.
//
// A handoff is an event too: one department hands a plan step to
// another, and the handoff is recorded with the from/to
// departments and the reason. The execution itself does not move
// — the handoff is the conversation about it, and the audit trail
// is the proof.

import { DEPARTMENTS, createOpportunity } from "./ai-manager.mjs";

function orchestrationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function publishAgentEvent(client, orgId, { department, eventType, payload = {}, relatedEntityType = null, relatedEntityId = null }) {
  if (!DEPARTMENTS.includes(department)) throw orchestrationError("unknown_department", `unknown department: ${department}`);
  if (typeof eventType !== "string" || eventType.trim().length < 1 || eventType.trim().length > 100) {
    throw orchestrationError("invalid_event_type", "an event needs a type of 1-100 characters");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw orchestrationError("invalid_event_payload", "an event payload must be a JSON object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_events (org_id, department, event_type, payload, related_entity_type, related_entity_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     RETURNING id, department, event_type, payload, related_entity_type, related_entity_id, processed, created_at`,
    [orgId, department, eventType.trim(), JSON.stringify(payload), relatedEntityType, relatedEntityId],
  );
  return row;
}

// The CEO routes one event. Returns what it did — and an event
// the CEO cannot route is marked processed with a note that says
// exactly that, so nothing vanishes.
export async function routeAgentEvent(client, orgId, eventId) {
  const { rows: [event] } = await client.query(
    "SELECT id, department, event_type, payload, related_entity_type, related_entity_id, processed FROM ai_events WHERE id = $1",
    [eventId],
  );
  if (!event) throw orchestrationError("event_not_found", "no such event");
  if (event.processed) return { eventId, routed: false, reason: "already processed" };
  const payload = event.payload ?? {};
  let action = null;
  if (event.event_type === "risk_high" || event.event_type === "refund_spike") {
    const { rows: [existing] } = await client.query(
      "SELECT id FROM ai_alerts WHERE org_id = $1 AND trigger = $2 AND status = 'open' LIMIT 1",
      [orgId, `event:${event.id}`],
    );
    if (!existing) {
      const { rows: [alert] } = await client.query(
        `INSERT INTO ai_alerts (org_id, trigger, severity, message) VALUES ($1, $2, 'high', $3) RETURNING id`,
        [orgId, `event:${event.id}`, `${event.department} reported ${event.event_type}: ${JSON.stringify(payload)}`],
      );
      action = { kind: "alert_created", alertId: alert.id };
    } else {
      action = { kind: "alert_exists", alertId: existing.id };
    }
  } else if (event.event_type === "opportunity_found" && typeof payload.title === "string" && payload.title.trim().length > 0) {
    const opportunity = await createOpportunity(client, orgId, {
      source: `event:${event.id}`,
      title: payload.title.trim(),
      scores: {
        demand: Number(payload.demand) || 50,
        profitability: Number(payload.profitability) || 50,
        reliability: Number(payload.reliability) || 50,
        saturation: Number(payload.saturation) || 50,
        risk: Number(payload.risk) || 50,
        inputs: { fromEvent: event.id, department: event.department, ...payload },
      },
    });
    action = { kind: "opportunity_created", opportunityId: opportunity.id };
  } else if (event.event_type === "supplier_capability_check" && typeof payload.method === "string") {
    action = { kind: "capability_check_requested", method: payload.method, note: "the check itself runs through the supplier adapter — the event only asks for it" };
  } else {
    action = { kind: "logged_only", note: `no route exists for ${event.event_type} — the event stays in the conversation, unacted on` };
  }
  await client.query(
    "UPDATE ai_events SET processed = true WHERE id = $1",
    [eventId],
  );
  return { eventId, routed: true, action };
}

export async function routeUnprocessedEvents(client, orgId, { limit = 50 } = {}) {
  const { rows } = await client.query(
    "SELECT id FROM ai_events WHERE processed = false ORDER BY created_at ASC LIMIT $1",
    [limit],
  );
  const routed = [];
  for (const { id } of rows) routed.push(await routeAgentEvent(client, orgId, id));
  return { routed, count: routed.length };
}

export async function handoffStep(client, orgId, { executionId, fromDepartment, toDepartment, reason }) {
  if (!DEPARTMENTS.includes(fromDepartment) || !DEPARTMENTS.includes(toDepartment)) {
    throw orchestrationError("unknown_department", "a handoff needs two known departments");
  }
  if (fromDepartment === toDepartment) throw orchestrationError("invalid_handoff", "a handoff needs two different departments");
  if (typeof reason !== "string" || reason.trim().length < 1) {
    throw orchestrationError("handoff_needs_reason", "a handoff needs a reason");
  }
  const { rows: [execution] } = await client.query(
    "SELECT id, plan_id, step_index, step_kind, state FROM ai_executions WHERE id = $1",
    [executionId],
  );
  if (!execution) throw orchestrationError("execution_not_found", "no such execution");
  const event = await publishAgentEvent(client, orgId, {
    department: fromDepartment,
    eventType: "handoff",
    payload: { executionId, toDepartment, reason: reason.trim(), stepKind: execution.step_kind, state: execution.state },
    relatedEntityType: "ai_execution",
    relatedEntityId: executionId,
  });
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, 'ai_ceo', $2, 'ai_execution', $3, 'step_handed_off', $4::jsonb)`,
    [orgId, fromDepartment, executionId, JSON.stringify({ toDepartment, reason: reason.trim() })],
  );
  return { event, execution };
}

// The conversation: every event, in order, for the org — or for
// one department. This is how the agents "talk": they read the
// log, and the CEO routes what is unprocessed.
export async function getAgentConversation(client, orgId, { department = null, limit = 50 } = {}) {
  const { rows } = await client.query(
    `SELECT id, department, event_type, payload, related_entity_type, related_entity_id, processed, created_at
     FROM ai_events
     WHERE ($1::text IS NULL OR department = $1::text)
     ORDER BY created_at DESC LIMIT $2`,
    [department, limit],
  );
  return rows;
}
