/**
 * The rule-only reference engine (ADR-004 decision 3): evaluates the
 * rulebook's `denyIf`, `hold.when` and hold threshold deterministically,
 * through the one {@link evaluateCondition}. Content-driven risk belongs in a
 * developer's own {@link RiskEngine}.
 *
 * @since v2.0 (Phase 18)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import type { SessionView } from '../contracts.js';
import { evaluateCondition, readMeasure } from '../rulebook/target.js';
import type { NormalisedRulebook, SessionCondition } from '../rulebook/types.js';
import type { CallContext, Decision, RiskEngine, RuleHit } from './risk-engine.js';

/** Name and version the reference engine reports. */
export const RULE_ENGINE = Object.freeze({ name: 'mcpack-rules', version: '1' });

/**
 * Every engine {@link createRuleEngine} made, and nothing else: only it adds
 * here. The engine fires core's own rule IDs (`rules.no_entry`,
 * `measure.missing`, `hold.threshold`), which `runEngine`'s output check
 * refuses from any other engine (ADR-004 v1, risk engine rule 8). A copy of
 * one, or an engine with its name and version, isn't in the set.
 */
const BUILT_IN = new WeakSet<object>();

/**
 * True only for an engine {@link createRuleEngine} made: the one engine
 * exempt from the reserved rule IDs (ADR-004 v1, risk engine rule 8).
 *
 * @since v2.0 (Phase 20)
 */
export function isBuiltInRuleEngine(engine: unknown): boolean {
  return typeof engine === 'object' && engine !== null && BUILT_IN.has(engine);
}

/**
 * The reference engine: synchronous, and its decisions are well-formed by
 * construction (what `runEngine`'s output check would make of them, its
 * reserved rule IDs allowed for it alone), so the pipeline runs it directly
 * (P1-6; `runRuleEngine`).
 *
 * @since v2.0 (Phase 18)
 */
export interface RuleEngine extends RiskEngine {
  evaluateCall(ctx: CallContext, signal?: AbortSignal): Decision;
}

/**
 * Every hit an engine returned for one decision, before any cap (contracts
 * draft section 4, "Counted before any cap"). INTERNAL: beside the capped
 * `Decision`, never in it, so `RiskEngine`'s public contract is unchanged.
 */
export interface EngineHits {
  /** The sorted, distinct IDs of every hit. */
  readonly holdIds: readonly string[];
  /** The engine's own cap dropped at least one ID. */
  readonly capped: boolean;
}

const HITS = new WeakMap<object, EngineHits>();

/** Remember the full hit list of `decision`: all IDs found, and the IDs its capped list kept. */
export function noteEngineHits(decision: Decision, found: readonly string[], kept: readonly string[]): void {
  const all = [...new Set(found)].sort();
  HITS.set(decision, Object.freeze({ holdIds: Object.freeze(all), capped: all.length > new Set(kept).size }));
}

/** The full hit list of a decision `runEngine` or `runRuleEngine` made; undefined for any other object. */
export function engineHitsOf(decision: Decision): EngineHits | undefined {
  return HITS.get(decision);
}

/**
 * Whether a session condition holds, from the session without this call. A `reached` class that didn't fit counts
 * as reached. A rulebook with such a condition puts sessions in use, so a context without one is a fault: it holds,
 * as conditions fail closed.
 */
function sessionHolds(condition: SessionCondition, session: SessionView | undefined): boolean {
  if (session === undefined) return true;
  return condition.session === 'reached'
    ? session.dataClassesFull || session.dataClasses.includes(condition.dataClass)
    : session.unscreened.length > 0;
}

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
 * Like any engine's output after `runEngine`'s check, a decision lists at
 * most `PERSISTED_LIMITS.rulesFired` rules (a hold's 16 `when` conditions
 * plus the threshold keep the first 16; a deny's hits are all critical and
 * at most 16), each hit frozen.
 *
 * Called with an already-aborted signal, it throws the signal's reason, as
 * the conformance suite's F4 asks (20-09a). The pipeline calls it without a
 * signal (P1-6), so its decisions there don't change.
 *
 * @since v2.0 (Phase 18)
 */
export function createRuleEngine(rulebook: NormalisedRulebook): RuleEngine {
  const decide = (ctx: CallContext, outcome: Decision['outcome'], rulesFired: RuleHit[], approverRole?: string): Decision => {
    const kept = rulesFired.slice(0, PERSISTED_LIMITS.rulesFired);
    const decision: Decision = Object.freeze({
      outcome,
      decisionId: ctx.decisionId,
      policyHash: ctx.policyHash,
      engine: RULE_ENGINE,
      scores: Object.freeze({}),
      rulesFired: Object.freeze(kept.map((hit) => Object.freeze(hit))),
      ...(outcome === 'hold' ? { hold: Object.freeze({ reason: 'rule', approverRole }) } : {}),
    });
    // The hits as found, before the slice: a hold's threshold comes after up to 16 conditions (contracts draft section 4).
    noteEngineHits(decision, rulesFired.map((hit) => hit.id), kept.map((hit) => hit.id));
    return decision;
  };

  const made: RuleEngine = Object.freeze({
    ...RULE_ENGINE,
    evaluateCall(ctx: CallContext, signal?: AbortSignal): Decision {
      // An already-aborted signal stops it (ADR-004 v1 F4). The pipeline calls it without one (P1-6).
      signal?.throwIfAborted();
      const rule = Object.hasOwn(rulebook.tools, ctx.tool.name) ? rulebook.tools[ctx.tool.name] : undefined;
      if (rule === undefined) return decide(ctx, 'deny', [{ id: 'rules.no_entry', severity: 'critical' }]);
      const measure = readMeasure(rule, ctx.args);
      if (measure === undefined) return decide(ctx, 'deny', [{ id: 'measure.missing', severity: 'critical' }]);

      const holds = (c: (typeof rule.denyIf)[number]): boolean =>
        'session' in c ? sessionHolds(c, ctx.session) : evaluateCondition(c, ctx.args, rule.target);
      const denied = rule.denyIf
        .filter(holds)
        .map((c): RuleHit => ({ id: c.id, severity: 'critical' }));
      if (denied.length > 0) return decide(ctx, 'deny', denied);

      const hold = rule.hold;
      if (hold === undefined) return decide(ctx, 'allow', []);
      const hits: RuleHit[] = hold.when
        .filter(holds)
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
  BUILT_IN.add(made);
  return made;
}
