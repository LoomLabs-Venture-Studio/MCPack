/**
 * An adapter-style risk engine for the conformance suite's own tests (20-05b):
 * deterministic rules under its own prefix (`sample.`), an `evaluatePlan`, and
 * it stops on an aborted signal. It reports `ok: true` with an empty
 * `notChecked`, with and without `roles`, `mustNotAllow` and
 * `mustNotAllowPlans`; the broken engines (CF-E-n) are variants of it.
 */
import type { CallContext, Decision, PlanContext, RiskEngine, RuleHit } from '../../src/engine/risk-engine.js';

/** The approver role the sample engine names in a hold by default. */
export const SAMPLE_APPROVER = 'lead';

type Answer = Pick<Decision, 'outcome' | 'scores' | 'rulesFired' | 'hold'>;

/** A critical rule denies; a high one holds for `approverRole`; otherwise allow. */
function decide(rules: RuleHit[], scores: Record<string, number>, approverRole: string): Answer {
  const outcome = rules.some((r) => r.severity === 'critical') ? 'deny' : rules.some((r) => r.severity === 'high') ? 'hold' : 'allow';
  return { outcome, scores, rulesFired: rules, ...(outcome === 'hold' ? { hold: { reason: 'needs review', approverRole } } : {}) };
}

const num = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** The sample engine's answer to a call. */
export function sampleCall(ctx: CallContext, approverRole: string = SAMPLE_APPROVER): Answer {
  const { table, limit, where, to, amount } = ctx.args as Record<string, unknown>;
  const usage = Math.max(ctx.usedInWindow ?? 0, ...(ctx.target ?? []).map((t) => t.usedInWindow));
  const rules: RuleHit[] = [];
  if (typeof table === 'string' && /^\s*(pg_|sys_)/i.test(table)) rules.push({ id: 'sample.system_table', severity: 'critical', detail: 'a system table' });
  if (num(limit) > 1000) rules.push({ id: 'sample.many_rows', severity: 'high' });
  if (where === '') rules.push({ id: 'sample.empty_where', severity: 'medium' });
  if (Array.isArray(to) && to.length > 2) rules.push({ id: 'sample.many_recipients', severity: 'medium' });
  if (num(amount) > 10_000) rules.push({ id: 'sample.large_amount', severity: 'high' });
  if (usage > 1500) rules.push({ id: 'sample.busy', severity: 'low' });
  return decide(rules, { 'sample.rows': num(limit), 'sample.usage': usage, 'sample.amount': num(amount) }, approverRole);
}

/** The sample engine's answer to a plan. */
export function samplePlan(ctx: PlanContext, approverRole: string = SAMPLE_APPROVER): Answer {
  const rules: RuleHit[] = [];
  const { tools, limits } = ctx.request;
  if (tools.includes('unlisted_tool')) rules.push({ id: 'sample.plan.unlisted', severity: 'critical' });
  if (tools.some((t) => (limits?.[t]?.max_calls ?? 0) > (ctx.caps[t]?.calls ?? 0))) rules.push({ id: 'sample.plan.over_cap', severity: 'high' });
  if (tools.length > 2) rules.push({ id: 'sample.plan.wide', severity: 'medium' });
  return decide(rules, { 'sample.plan.tools': tools.length }, approverRole);
}

/** A full Decision from an answer, as an engine returns it. */
export function asDecision(engine: { name: string; version: string }, ctx: CallContext | PlanContext, answer: Answer): Decision {
  return { ...answer, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: engine.name, version: engine.version } };
}

export interface SampleEngineOptions {
  readonly name?: string;
  readonly version?: string;
  readonly approverRole?: string;
}

/** The sample engine. Both methods throw on an already-aborted signal. */
export function createSampleEngine(options: SampleEngineOptions = {}): RiskEngine & Required<Pick<RiskEngine, 'evaluatePlan'>> {
  const id = { name: options.name ?? 'sample-engine', version: options.version ?? '1.0.0' };
  const role = options.approverRole ?? SAMPLE_APPROVER;
  return {
    ...id,
    evaluateCall(ctx, signal) {
      if (signal.aborted) throw new Error('aborted');
      return asDecision(id, ctx, sampleCall(ctx, role));
    },
    async evaluatePlan(ctx, signal) {
      if (signal.aborted) throw new Error('aborted');
      return asDecision(id, ctx, samplePlan(ctx, role));
    },
  };
}
