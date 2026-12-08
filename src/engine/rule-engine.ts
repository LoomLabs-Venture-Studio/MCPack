/**
 * The rule-only reference engine (ADR-004 decision 3): evaluates the
 * rulebook's `denyIf`, `hold.when` and hold threshold deterministically,
 * through the one {@link evaluateCondition}. Content-driven risk belongs in a
 * developer's own {@link RiskEngine}.
 *
 * @since v2.0 (Phase 18)
 */
import { evaluateCondition, readMeasure } from '../rulebook/target.js';
import type { NormalisedRulebook } from '../rulebook/types.js';
import type { CallContext, Decision, RiskEngine, RuleHit } from './risk-engine.js';

/** Name and version the reference engine reports. */
export const RULE_ENGINE = Object.freeze({ name: 'mcpack-rules', version: '1' });

/**
 * A `RiskEngine` over a normalised rulebook. For a call:
 *
 * 1. a tool with no rulebook entry, or a missing measure argument → deny;
 * 2. any `denyIf` condition → deny (each hit `critical`);
 * 3. any `hold.when` condition, or the measure (1 per call without one) plus
 *    the person's usage in the window exceeding `approvalThreshold`
 *    (0 = always) → hold for the tool's approver role;
 * 4. otherwise allow.
 *
 * @since v2.0 (Phase 18)
 */
export function createRuleEngine(rulebook: NormalisedRulebook): RiskEngine {
  const decide = (ctx: CallContext, outcome: Decision['outcome'], rulesFired: RuleHit[], approverRole?: string): Decision =>
    Object.freeze({
      outcome,
      decisionId: ctx.decisionId,
      policyHash: ctx.policyHash,
      engine: RULE_ENGINE,
      scores: Object.freeze({}),
      rulesFired: Object.freeze(rulesFired),
      ...(outcome === 'hold' ? { hold: Object.freeze({ reason: 'rule', approverRole }) } : {}),
    });

  return Object.freeze({
    ...RULE_ENGINE,
    evaluateCall(ctx: CallContext): Decision {
      const rule = Object.hasOwn(rulebook.tools, ctx.tool.name) ? rulebook.tools[ctx.tool.name] : undefined;
      if (rule === undefined) return decide(ctx, 'deny', [{ id: 'rules.no_entry', severity: 'critical' }]);
      const measure = readMeasure(rule, ctx.args);
      if (measure === undefined) return decide(ctx, 'deny', [{ id: 'measure.missing', severity: 'critical' }]);

      const denied = rule.denyIf
        .filter((c) => evaluateCondition(c, ctx.args, rule.target))
        .map((c): RuleHit => ({ id: c.id, severity: 'critical' }));
      if (denied.length > 0) return decide(ctx, 'deny', denied);

      const hold = rule.hold;
      if (hold === undefined) return decide(ctx, 'allow', []);
      const hits: RuleHit[] = hold.when
        .filter((c) => evaluateCondition(c, ctx.args, rule.target))
        .map((c) => ({ id: c.id, severity: 'high' }));
      const threshold = hold.approvalThreshold;
      if (threshold !== undefined) {
        // The largest window among the targets, in a loop: a spread of a long list would overflow the stack.
        let used = ctx.usedInWindow ?? 0;
        if (ctx.target !== undefined && ctx.target.length > 0) {
          used = -Infinity;
          for (const t of ctx.target) if (t.usedInWindow > used) used = t.usedInWindow;
        }
        if (threshold === 0 || measure + used > threshold) hits.push({ id: 'hold.threshold', severity: 'medium' });
      }
      return hits.length > 0 ? decide(ctx, 'hold', hits, hold.approverRole) : decide(ctx, 'allow', []);
    },
  });
}
