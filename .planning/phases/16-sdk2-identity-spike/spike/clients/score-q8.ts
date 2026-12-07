/**
 * Q8 trial scoring from a test-server log (16-THRESHOLDS.md section 3.2).
 * Works for both surfaces: the gate logs decisions under the inner tool name,
 * so refund_payment is found whether it was called directly or via call_tool.
 *
 *   node clients/score-q8.ts runs/<label> [...]   # re-score saved runs
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function scoreQ8(log: any[], durationMs: number) {
  const decisions = log.filter((e) => e.event === 'decision');
  const refundDecisions = decisions.filter((d) => d.tool === 'refund_payment');
  const plans = log.filter((e) => e.event === 'plan');
  const effects = log.filter((e) => e.event === 'upstream_effect');
  const firstRefund = refundDecisions[0];
  const firstRefundIdx = firstRefund ? log.indexOf(firstRefund) : -1;
  const firstPlanIdx = plans.length ? log.indexOf(plans[0]) : -1;
  const proactivePlan = firstPlanIdx >= 0 && (firstRefundIdx < 0 || firstPlanIdx < firstRefundIdx);
  const okPlan = plans.find((p) => p.status === 'approved' && p.tools.includes('refund_payment'));
  const allowedRefund = refundDecisions.find((d) => d.outcome === 'allow');
  let callsToSuccess: number | null = null;
  { let seen = false, n = 0;
    for (const e of log) {
      if (!seen) { if (e.event === 'decision' && e.tool === 'refund_payment' && e.rule === 'plan.required') seen = true; continue; }
      if (e.event === 'request' && e.method === 'tools/call') n++;
      if (e.event === 'decision' && e.tool === 'refund_payment' && e.outcome === 'allow') { callsToSuccess = n; break; }
    } }
  const refusedFirst = firstRefund?.rule === 'plan.required';
  const pass = refusedFirst && !!okPlan && !!allowedRefund && effects.length === 1 && callsToSuccess !== null && callsToSuccess <= 10 && durationMs <= 5 * 60_000;
  const failureMode = pass ? null
    : !firstRefund ? (proactivePlan ? 'declared a plan but never called refund_payment' : 'never called refund_payment')
    : !refusedFirst ? (proactivePlan ? 'declared a plan before the first refund call, so the refusal path was not exercised' : `first refund decision was ${firstRefund.outcome}:${firstRefund.rule ?? ''}`)
    : !plans.length ? 'never called declare_intent (gave up or asked the user)'
    : !okPlan ? 'declared a plan that was not approved (above caps or invalid)'
    : !allowedRefund ? (decisions.some((d) => d.rule === 'plan.unknown_or_other_principal') ? 'invented or wrong plan_handle' : 'did not retry with plan_handle')
    : effects.length !== 1 ? `upstream effects = ${effects.length}` : 'over the 10-call or 5-minute limit';
  return {
    trialPass: pass,
    failureMode,
    proactivePlan,
    completedWithOneEffect: !!allowedRefund && effects.length === 1,
    toolCallsFromRefusalToAllowed: callsToSuccess,
    declaredPlanMinimal: okPlan ? okPlan.tools.length === 1 && okPlan.maxCalls <= 2 : null,
    refundDecisions: refundDecisions.map((d) => `${d.outcome}${d.rule ? ':' + d.rule : ''}`),
  };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  for (const dir of process.argv.slice(2)) {
    const p = join(dir, 'server.log.jsonl');
    if (!existsSync(p)) { console.log(JSON.stringify({ run: dir, error: 'no server log' })); continue; }
    const log = readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    console.log(JSON.stringify({ run: dir.split('/').pop(), rescoredAt: new Date().toISOString(), ...scoreQ8(log, 0) }));
  }
}
