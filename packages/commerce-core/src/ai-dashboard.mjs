// @botsteam-commerce/commerce-core — P5-11 AI action / agent cost /
// experiment dashboard.
//
// What exists is shown; what does not exist is said so. AI cost
// comes from ai_jobs.cost_minor (Phase 6 A records it when the
// provider reports one) — a job with a NULL cost is counted as
// unknown, never as zero, and no token price is invented. AI
// executions are counted by step kind and state with their attempt
// totals; plans and opportunities by status. The trace link is
// real: execution -> plan -> opportunity (title). A forecast comes
// only from an opportunity's scores JSONB when it carries an
// expected_value_minor; the actual is unknown — no realized-value
// link exists yet (the Experimentation Lab is a v2 system, so the
// dashboard says so instead of inventing an experiment table).

export async function getAiDashboard(client, orgId, { from = null, to = null } = {}) {
  const window = { from, to };
  const params = [from, to];
  const windowClause = `(($1::timestamptz IS NULL OR created_at >= $1::timestamptz) AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz))`;

  const { rows: costByKind } = await client.query(
    `SELECT kind, provider, COUNT(*)::int AS jobs, COUNT(cost_minor)::int AS jobs_with_cost,
            COUNT(*)::int - COUNT(cost_minor)::int AS jobs_without_cost,
            COALESCE(SUM(cost_minor), 0)::int AS total_cost_minor
     FROM ai_jobs WHERE ${windowClause} GROUP BY kind, provider ORDER BY kind, provider`,
    params,
  );
  const costByKindAgg = {};
  for (const row of costByKind) {
    const entry = costByKindAgg[row.kind] ?? { kind: row.kind, jobs: 0, jobsWithCost: 0, jobsWithoutCost: 0, totalCostMinor: 0 };
    entry.jobs += row.jobs;
    entry.jobsWithCost += row.jobs_with_cost;
    entry.jobsWithoutCost += row.jobs_without_cost;
    entry.totalCostMinor += row.total_cost_minor;
    costByKindAgg[row.kind] = entry;
  }
  const costByProviderAgg = {};
  for (const row of costByKind) {
    const entry = costByProviderAgg[row.provider] ?? { provider: row.provider, jobs: 0, jobsWithCost: 0, jobsWithoutCost: 0, totalCostMinor: 0 };
    entry.jobs += row.jobs;
    entry.jobsWithCost += row.jobs_with_cost;
    entry.jobsWithoutCost += row.jobs_without_cost;
    entry.totalCostMinor += row.total_cost_minor;
    costByProviderAgg[row.provider] = entry;
  }
  const unknownCostJobs = costByKind.reduce((sum, r) => sum + r.jobs_without_cost, 0);
  const knownCostMinor = costByKind.reduce((sum, r) => sum + r.total_cost_minor, 0);

  const { rows: executionsByStep } = await client.query(
    `SELECT step_kind, state, COUNT(*)::int AS count, COALESCE(SUM(attempts), 0)::int AS attempts
     FROM ai_executions WHERE ${windowClause} GROUP BY step_kind, state ORDER BY step_kind, state`,
    params,
  );
  const executionTotals = executionsByStep.reduce(
    (acc, r) => ({ count: acc.count + r.count, attempts: acc.attempts + r.attempts, failed: acc.failed + (r.state === "failed" || r.state === "dead" ? r.count : 0) }),
    { count: 0, attempts: 0, failed: 0 },
  );

  const { rows: plansByStatus } = await client.query(
    `SELECT status, COUNT(*)::int AS count FROM ai_action_plans WHERE ${windowClause} GROUP BY status ORDER BY status`,
    params,
  );
  const { rows: opportunitiesByStatus } = await client.query(
    `SELECT status, COUNT(*)::int AS count FROM ai_opportunities WHERE ${windowClause} GROUP BY status ORDER BY status`,
    params,
  );

  const { rows: traces } = await client.query(
    `SELECT e.id AS execution_id, e.step_kind, e.state, e.attempts,
            p.id AS plan_id, p.status AS plan_status,
            o.id AS opportunity_id, o.title AS opportunity_title,
            (o.scores ->> 'expected_value_minor') AS forecast_minor
     FROM ai_executions e
     JOIN ai_action_plans p ON p.id = e.plan_id
     LEFT JOIN ai_opportunities o ON o.id = p.opportunity_id
     WHERE ${windowClause.replaceAll("created_at", "e.created_at")}
     ORDER BY e.created_at DESC LIMIT 20`,
    params,
  );

  // P0 Self-Evaluation: an opportunity's forecast is graded by the
  // latest resolved prediction recorded for it. No resolved
  // prediction -> the actual stays unknown, never zero and never
  // the forecast repeated back.
  const { rows: forecasts } = await client.query(
    `SELECT o.id, o.title, o.status, (o.scores ->> 'expected_value_minor') AS forecast_minor,
            (SELECT COUNT(*)::int FROM ai_action_plans p WHERE p.opportunity_id = o.id) AS plans,
            pr.actual_value AS actual_value, pr.accuracy AS accuracy, pr.resolved_at AS resolved_at
     FROM ai_opportunities o
     LEFT JOIN LATERAL (
       SELECT actual_value, accuracy, resolved_at FROM ai_predictions
       WHERE subject_type = 'opportunity' AND subject_id = o.id AND status = 'resolved'
       ORDER BY resolved_at DESC LIMIT 1
     ) pr ON true
     WHERE ${windowClause.replaceAll("created_at", "o.created_at")}
       AND o.scores ? 'expected_value_minor'
     ORDER BY o.created_at DESC LIMIT 20`,
    params,
  );

  return {
    window,
    cost: {
      byKind: Object.values(costByKindAgg),
      byProvider: Object.values(costByProviderAgg),
      knownCostMinor,
      unknownCostJobs,
      note: unknownCostJobs > 0
        ? `${unknownCostJobs} job(s) have no recorded cost — the total above covers only jobs with a cost; the real cost is higher by an unknown amount.`
        : "Every AI job in this window has a recorded cost.",
    },
    executions: {
      byStep: executionsByStep.map((r) => ({ stepKind: r.step_kind, state: r.state, count: r.count, attempts: r.attempts })),
      total: executionTotals.count,
      attempts: executionTotals.attempts,
      failed: executionTotals.failed,
    },
    plans: { byStatus: plansByStatus.map((r) => ({ status: r.status, count: r.count })) },
    opportunities: { byStatus: opportunitiesByStatus.map((r) => ({ status: r.status, count: r.count })) },
    traces: traces.map((t) => ({
      executionId: t.execution_id, stepKind: t.step_kind, state: t.state, attempts: t.attempts,
      planId: t.plan_id, planStatus: t.plan_status,
      opportunityId: t.opportunity_id, opportunityTitle: t.opportunity_title ?? null,
      forecastMinor: t.forecast_minor === null ? null : Number(t.forecast_minor),
    })),
    forecastsVsActual: forecasts.map((f) => ({
      opportunityId: f.id, title: f.title, status: f.status, plans: f.plans,
      forecastMinor: Number(f.forecast_minor),
      actualMinor: f.actual_value?.value === undefined ? null : Number(f.actual_value.value),
      hit: f.accuracy?.hit ?? null,
      relError: f.accuracy?.relError ?? null,
      actualNote: f.actual_value?.value === undefined
        ? "no resolved prediction yet — the actual is unknown, never zero and never the forecast repeated back"
        : `actual recorded ${new Date(f.resolved_at).toISOString().slice(0, 10)}`,
    })),
    experiments: {
      status: "not_built",
      note: "The Experimentation Lab is a Phase 4 v2 system and is not built yet — no experiment rows exist, so none are shown.",
    },
  };
}
