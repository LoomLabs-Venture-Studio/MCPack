/**
 * The decision pipeline (ADR-003 §1; D-18-15). Every `tools/call`, direct or
 * through `call_tool`, passes these stages in order; the first stage that
 * refuses decides the answer and no later stage runs:
 *
 * 1. raw request scan and identity: done at ingress and by the gate before
 *    {@link runPipeline} is called;
 * 2. role: the tool is visible to the caller's role → else `Unknown tool`;
 * 3. `hold_id` present: the check-back branch (hook, 18-10); nothing below runs;
 * 4. static hard rules (`forbiddenFor`) → the generic refusal;
 * 5. arguments: `parseStrict` against the tool's schema, after the reserved
 *    arguments are stripped, and the measure argument present (D-18-34) →
 *    the generic refusal;
 * 6. plan checks through {@link PlanLookup} for a tool that needs a plan →
 *    `PLAN_REQUIRED` without a handle, else one of the five fixed hints;
 * 7. argument-dependent hard rules (`denyIf`, through the rule-only engine),
 *    then the configured `RiskEngine`, each through `runEngine` → the generic
 *    refusal for `deny`; stage 8 for `hold`;
 * 8. hold admission (hook, 18-10; default: the generic refusal);
 * 9. reservation (hook, 18-09; default: nothing to reserve), then dispatch
 *    of the canonical arguments only.
 *
 * Deterministic: the same principal, arguments, policy hash, engine version,
 * plan and quota state and clock give the same outcome and rules fired. The
 * decision ID is random per call and is never an input to any stage.
 *
 * @since v2.0 (Phase 18)
 */
import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { canonicalise, parseStrict, RESERVED_ARGUMENTS, stripReserved } from '../canonical.js';
import type { StrictReason, StrictResult, StrictSchema } from '../canonical.js';
import type { Principal } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import { createRuleEngine } from '../engine/rule-engine.js';
import { runEngine } from '../engine/risk-engine.js';
import type { CallContext, Decision, PlanView, RiskEngine, RunEngineOptions } from '../engine/risk-engine.js';
import { readMeasure } from '../rulebook/target.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import { genericRefusal, planHint, planRequired } from './refusals.js';
import type { PlanHint } from './refusals.js';

// ─── Plans (18-08 implements) ───────────────────────────────────────────────────

/**
 * What stage 6 asks the plan store. `handle` is the caller's `plan_handle`
 * as sent. Another principal's handle and an unknown handle must take one
 * code path and give the same answer (PH-2).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanQuery {
  readonly handle: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly measure: number;
  readonly policyHash: Digest;
  readonly now: number;
}

/**
 * Plan checks 1 to 6 of ADR-003 §1: a usable plan, or one fixed hint and the
 * rule behind it (evidence only, never the wire).
 *
 * @since v2.0 (Phase 18)
 */
export type PlanCheck =
  | { readonly ok: true; readonly plan: PlanView }
  | { readonly ok: false; readonly hint: PlanHint; readonly rule: string };

/** @since v2.0 (Phase 18) */
export interface PlanLookup {
  check(query: PlanQuery): PlanCheck | Promise<PlanCheck>;
}

/**
 * The plan lookup until 18-08: there are no plans, so every handle is "not
 * valid for this caller".
 *
 * @since v2.0 (Phase 18)
 */
export const NO_PLANS: PlanLookup = Object.freeze({
  check: (): PlanCheck => ({ ok: false, hint: 'invalid', rule: 'plan.unknown_or_other_principal' }),
});

// ─── Hooks for stages 3, 8 and 9 ────────────────────────────────────────────────

/**
 * The call as it reaches a hook: arguments strictly parsed, reserved names
 * stripped, in canonical form.
 *
 * @since v2.0 (Phase 18)
 */
export interface StagedCall {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly measure: number;
  readonly plan: PlanView | undefined;
  readonly now: number;
}

/**
 * Stage hooks that later plans fill: the check-back (18-10), hold admission
 * (18-10) and the reservation (18-09). Each default fails closed or does
 * nothing, as stated.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineHooks {
  /** Stage 3. Default: the generic refusal (no holds exist yet). */
  checkBack?(input: {
    readonly decisionId: string;
    readonly principal: Principal;
    readonly role: string | undefined;
    readonly tool: string;
    readonly holdId: unknown;
  }): CallToolResult | Promise<CallToolResult>;
  /** Stage 8. Default: the generic refusal (no hold admission yet, so a hold fails closed). */
  admitHold?(call: StagedCall, decision: Decision): CallToolResult | Promise<CallToolResult>;
  /** Stage 9. `false` refuses with the generic refusal. Default: nothing to reserve. */
  reserve?(call: StagedCall): boolean | Promise<boolean>;
}

// ─── Configuration and outcome ──────────────────────────────────────────────────

/**
 * Everything the pipeline is built from, once at startup.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineConfig {
  /** Each callable tool's input schema. */
  readonly schemas: ReadonlyMap<string, StrictSchema>;
  /** Stage 2: is the tool visible to this role? */
  isVisible(tool: string, role: string | undefined): boolean;
  readonly rulebook?: NormalisedRulebook | undefined;
  readonly policyHash?: Digest | undefined;
  readonly riskEngine?: RiskEngine | undefined;
  readonly plans?: PlanLookup | undefined;
  readonly hooks?: PipelineHooks | undefined;
  readonly engineOptions?: RunEngineOptions | undefined;
  /** Stage 9's dispatch, with the canonical arguments only. */
  dispatch(call: StagedCall, signal: AbortSignal): Promise<CallToolResult>;
}

/**
 * One call through the pipeline.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineInput {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: unknown;
  readonly now: number;
  /** The request's abort signal, passed to dispatch. */
  readonly signal: AbortSignal;
}

/**
 * The stage that decided, the outcome and the rules behind it (evidence
 * only), and the answer.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineOutcome {
  readonly stage: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  readonly outcome: 'allow' | 'deny' | 'hold';
  readonly rulesFired: readonly string[];
  readonly result: CallToolResult;
}

/** The policy hash an engine sees when there is no rulebook: sha384 of `null`. */
export const NO_RULEBOOK_POLICY_HASH: Digest = `sha384:${createHash('sha384').update('null').digest('base64url')}`;

const unknownTool = (name: string): CallToolResult => ({
  content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  isError: true,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `Object.prototype` or `null`: a `Date`, `Map` or class instance is not JSON arguments. */
function isPlainPrototype(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** An own data property of a plain object, else undefined. */
function ownValue(args: unknown, key: string): unknown {
  if (!isRecord(args)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(args, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/**
 * Build the pipeline. The rule-only engine is built once from the rulebook.
 *
 * @since v2.0 (Phase 18)
 */
export function createPipeline(config: PipelineConfig): (input: PipelineInput) => Promise<PipelineOutcome> {
  const { schemas, rulebook, riskEngine } = config;
  const plans = config.plans ?? NO_PLANS;
  const hooks = config.hooks ?? {};
  const policy = config.policyHash ?? NO_RULEBOOK_POLICY_HASH;
  const ruleEngine = rulebook === undefined ? undefined : createRuleEngine(rulebook);
  const engines: readonly RiskEngine[] = [ruleEngine, riskEngine].filter((e): e is RiskEngine => e !== undefined);
  const engineOptions = config.engineOptions ?? {};

  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;

  return async (input: PipelineInput): Promise<PipelineOutcome> => {
    const { decisionId, principal, role, tool, now } = input;
    const refuse = (stage: PipelineOutcome['stage'], rulesFired: readonly string[]): PipelineOutcome => ({
      stage,
      outcome: 'deny',
      rulesFired,
      result: genericRefusal(decisionId),
    });

    // Stage 2: role.
    if (!config.isVisible(tool, role)) {
      return { stage: 2, outcome: 'deny', rulesFired: ['role.not_visible'], result: unknownTool(tool) };
    }

    // Stage 3: check-back. Nothing below runs.
    const holdId = ownValue(input.args, 'hold_id');
    if (holdId !== undefined) {
      const result =
        hooks.checkBack === undefined
          ? genericRefusal(decisionId)
          : await hooks.checkBack({ decisionId, principal, role, tool, holdId });
      return { stage: 3, outcome: 'deny', rulesFired: ['hold.check_back'], result };
    }

    // Stage 4: static hard rules.
    const rule = ruleOf(tool);
    if (rule !== undefined && role !== undefined && rule.forbiddenFor.includes(role)) {
      return refuse(4, ['rules.forbidden']);
    }

    // Stage 5: arguments.
    const raw = input.args === undefined ? {} : input.args;
    if (!isRecord(raw) || !isPlainPrototype(raw)) return refuse(5, ['args.not_object']);
    const handle = ownValue(raw, 'plan_handle');
    const schema = schemas.get(tool) ?? {};
    // D-18-37: full strict parsing for a tool with a rulebook entry; the
    // always-on checks only (prototype keys, own-property lookup, unknown keys
    // only where the schema says additionalProperties: false) otherwise.
    const parsed = rule === undefined ? parseLoose(schema, stripReserved(raw)) : parseStrict(schema, stripReserved(raw));
    if (!parsed.ok) return refuse(5, [`args.${parsed.reason}`]);
    const measure = rule === undefined ? 1 : readMeasure(rule, parsed.args);
    if (measure === undefined) return refuse(5, ['measure.missing']);
    const canonicalArgs = canonicalise(parsed.args);
    const args = Object.freeze(JSON.parse(canonicalArgs) as Record<string, unknown>);

    // Stage 6: plan checks.
    let plan: PlanView | undefined;
    if (rule?.needsPlan === true) {
      if (handle === undefined) {
        return { stage: 6, outcome: 'deny', rulesFired: ['plan.required'], result: planRequired(decisionId) };
      }
      const check: PlanCheck =
        typeof handle === 'string'
          ? await plans.check({ handle, principal, role, tool, args, measure, policyHash: policy, now })
          : { ok: false, hint: 'invalid', rule: 'plan.unknown_or_other_principal' };
      if (!check.ok) {
        return { stage: 6, outcome: 'deny', rulesFired: [check.rule], result: planHint(check.hint, decisionId) };
      }
      plan = check.plan;
    }

    const staged: StagedCall = Object.freeze({ decisionId, principal, role, tool, args, canonicalArgs, measure, plan, now });

    // Stage 7: argument-dependent hard rules (the rule engine), then the configured engine.
    let held: Decision | undefined;
    const fired: string[] = [];
    if (engines.length > 0) {
      const ctx: CallContext = Object.freeze({
        decisionId,
        principal,
        role,
        tool: Object.freeze({
          name: tool,
          sensitive: rule?.target?.sensitive === true,
          needsPlan: rule?.needsPlan === true,
        }),
        args,
        canonicalArgs,
        ...(plan === undefined ? {} : { plan }),
        usedInWindow: 0,
        policyHash: policy,
        mode: 'enforce' as const,
        now,
      });
      for (const engine of engines) {
        const decision = await runEngine(engine, ctx, engineOptions);
        for (const hit of decision.rulesFired) fired.push(hit.id);
        if (decision.outcome === 'deny') return refuse(7, fired);
        if (decision.outcome === 'hold') held ??= decision;
      }
    }

    // Stage 8: hold admission.
    if (held !== undefined) {
      const result =
        hooks.admitHold === undefined ? genericRefusal(decisionId) : await hooks.admitHold(staged, held);
      return { stage: 8, outcome: 'hold', rulesFired: fired, result };
    }

    // Stage 9: reservation, then dispatch.
    if (hooks.reserve !== undefined && !(await hooks.reserve(staged))) return refuse(9, ['quota.reserve_failed']);
    return { stage: 9, outcome: 'allow', rulesFired: fired, result: await config.dispatch(staged, input.signal) };
  };
}

type LooseSchema = StrictSchema & { readonly additionalProperties?: unknown };

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 64;

class LooseRefusal {
  constructor(readonly reason: StrictReason) {}
}

/**
 * The checks every tool gets (D-18-37; ADR-003 §5a): a deep copy into
 * null-prototype objects; `__proto__`, `constructor` and `prototype` refused
 * at any depth; nesting past 64 refused; only JSON values (a `Date`, a class
 * instance or a function is refused); an unknown key refused only where the
 * schema says `additionalProperties: false`, looked up with `Object.hasOwn`.
 * `required` and types stay the tool's own business.
 *
 * @since v2.0 (Phase 18)
 */
export function parseLoose(schema: StrictSchema, raw: unknown): StrictResult {
  try {
    return { ok: true, args: looseValue(schema as LooseSchema, raw, 1) as Record<string, unknown> };
  } catch (error) {
    if (error instanceof LooseRefusal) return { ok: false, reason: error.reason };
    throw error;
  }
}

function looseValue(schema: LooseSchema, value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new LooseRefusal('too_deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new LooseRefusal('not_finite');
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => looseValue((schema.items ?? {}) as LooseSchema, item, depth + 1));
  if (typeof value !== 'object') throw new LooseRefusal('wrong_type');
  if (!isPlainPrototype(value)) throw new LooseRefusal('wrong_type');
  const properties = schema.properties;
  const closed = schema.additionalProperties === false;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new LooseRefusal('forbidden_key');
    const known = properties !== undefined && Object.hasOwn(properties, key);
    if (!known && closed) throw new LooseRefusal('unknown_key');
    out[key] = looseValue((known ? properties[key]! : {}) as LooseSchema, (value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

/**
 * Refuse a tool whose input schema declares a reserved argument
 * (`plan_handle`, `hold_id`; ADR-003 §2, D-18-17). Startup check.
 *
 * @since v2.0 (Phase 18)
 */
export function reservedArgumentOf(inputSchema: unknown): string | undefined {
  const properties = ownValue(inputSchema, 'properties');
  if (!isRecord(properties)) return undefined;
  return RESERVED_ARGUMENTS.find((name) => Object.hasOwn(properties, name));
}
