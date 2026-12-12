/**
 * The suite's inputs (contracts draft §3.2, §3.3): valid, deep-frozen
 * contexts, and the option checks.
 *
 * Every context the suite hands an engine is a deep-frozen copy, so neither
 * the engine nor the suite can change the caller's objects. `canonicalArgs`
 * is always core's `canonicalise(args)`: a given one that differs is invalid
 * input. Options are checked before any check runs; an invalid one throws
 * `MCPack: …` naming it. Nothing here throws for an adapter's fault.
 *
 * The option helpers are internal and shared by every `check*` function.
 *
 * @since v2.0 (Phase 20)
 */
import { canonicalise } from '../canonical.js';
import { escapeForDisplay } from '../display.js';
import type { CallContext, PlanContext } from '../engine/risk-engine.js';
import {
  BASE_NOW,
  DEFAULT_DECISION_ID,
  DEFAULT_POLICY_HASH,
  STATIC_PRINCIPAL,
  generateCallFields,
  generatePlanFields,
} from './seeded.js';

/** Freeze `value` and everything reachable from it; returns it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** A structured copy of an object the caller gave, named `where` in a refusal. */
function copyOf(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`MCPack: ${where} must be an object.`);
  try {
    return structuredClone(value) as Record<string, unknown>;
  } catch {
    throw new TypeError(`MCPack: ${where} must hold only plain data (structuredClone refused it).`);
  }
}

/** A field the caller gave, or the default; a field given as `undefined` stays `undefined`. */
function field<T>(given: Record<string, unknown>, key: string, fallback: T): T {
  return (Object.hasOwn(given, key) ? given[key] : fallback) as T;
}

/** A valid, deep-frozen call context from `partial` (internal); `where` names it in a refusal. */
export function makeCallContext(partial: unknown, where: string): CallContext {
  const given = partial === undefined ? {} : copyOf(partial, where);
  const args = field<unknown>(given, 'args', {});
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new TypeError(`MCPack: ${where}.args must be an object.`);
  let canonicalArgs: string;
  try {
    canonicalArgs = canonicalise(args);
  } catch (error: unknown) {
    // canonicalise's refusals are fixed texts that carry none of the input.
    const reason = error instanceof Error ? error.message.replace(/^MCPack: /, '') : 'it was refused';
    throw new TypeError(`MCPack: ${where}.args is not canonical JSON data: ${reason}`);
  }
  if (Object.hasOwn(given, 'canonicalArgs') && given.canonicalArgs !== canonicalArgs) {
    throw new TypeError(`MCPack: ${where}.canonicalArgs is not the canonical JSON (RFC 8785) of its args; leave it out and it is computed.`);
  }
  return deepFreeze({
    ...given,
    decisionId: field(given, 'decisionId', DEFAULT_DECISION_ID),
    principal: field(given, 'principal', STATIC_PRINCIPAL),
    role: field(given, 'role', 'agent'),
    tool: field(given, 'tool', { name: 'sample_tool', sensitive: false, needsPlan: false }),
    args,
    canonicalArgs,
    policyHash: field(given, 'policyHash', DEFAULT_POLICY_HASH),
    mode: field(given, 'mode', 'enforce'),
    now: field(given, 'now', BASE_NOW),
  }) as CallContext;
}

/** A valid, deep-frozen plan context from `partial` (internal); `where` names it in a refusal. */
export function makePlanContext(partial: unknown, where: string): PlanContext {
  const given = partial === undefined ? {} : copyOf(partial, where);
  return deepFreeze({
    ...given,
    decisionId: field(given, 'decisionId', DEFAULT_DECISION_ID),
    principal: field(given, 'principal', STATIC_PRINCIPAL),
    role: field(given, 'role', 'agent'),
    request: field(given, 'request', { goal: 'a conformance check', tools: ['sample_tool'] }),
    caps: field(given, 'caps', {}),
    policyHash: field(given, 'policyHash', DEFAULT_POLICY_HASH),
    mode: field(given, 'mode', 'enforce'),
    now: field(given, 'now', BASE_NOW),
  }) as PlanContext;
}

/**
 * A valid, deep-frozen CallContext, with defaults for every field not given (a
 * static principal, role 'agent', a tool 'sample_tool'). `canonicalArgs` is
 * computed from `args` with core's canonical JSON; a given one that differs
 * throws `MCPack: …`. The caller's objects are copied, never frozen.
 *
 * @since v2.0 (Phase 20)
 */
export function callContext(partial?: Partial<CallContext>): CallContext {
  return makeCallContext(partial, 'callContext');
}

/**
 * The same for PlanContext: a valid, deep-frozen copy with defaults for every
 * field not given (a static principal, role 'agent', a request for
 * 'sample_tool', no caps).
 *
 * @since v2.0 (Phase 20)
 */
export function planContext(partial?: Partial<PlanContext>): PlanContext {
  return makePlanContext(partial, 'planContext');
}

// ── Option checks (internal, shared by every check* function) ───────────────

/**
 * The options object read once into a record. Not an object, or a key the
 * function doesn't take, throws: a misspelt option would otherwise drop a
 * check silently (a missing `mustNotAllow` skips F3 without counting against
 * `ok`). A key whose value is `undefined` counts as not given.
 */
export function readOptionsRecord(options: unknown, fn: string, known: readonly string[]): Record<string, unknown> {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError(`MCPack: ${fn}'s options must be an object.`);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) throw new TypeError(`MCPack: ${fn} has no option "${escapeForDisplay(key)}".`);
    const value: unknown = (options as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** A non-empty array option, or `undefined` when not given. */
export function arrayOption(value: unknown, name: string, empty?: string): readonly unknown[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`MCPack: options.${name} must be an array.`);
  if (value.length === 0) throw new TypeError(empty ?? `MCPack: options.${name} is empty; leave it out, or give at least one.`);
  return value;
}

/** An integer option from `min` to `max`, or `fallback`. */
export function integerOption(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`MCPack: options.${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** `seed`: any safe integer; default 1. */
export function seedOption(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError('MCPack: options.seed must be an integer.');
  return value;
}

/** `label`: a string, or `undefined`. */
export function labelOption(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== 'string') throw new TypeError('MCPack: options.label must be a string.');
  return value;
}

/** A boolean option, or `fallback`. */
export function booleanOption(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`MCPack: options.${name} must be true or false.`);
  return value;
}

// ── checkRiskEngine's options ────────────────────────────────────────────────

/**
 * `checkRiskEngine`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface RiskEngineCheckOptions {
  readonly contexts?: readonly CallContext[]; // default: 200 generated (seeded)
  readonly plans?: readonly PlanContext[]; // default: 50 generated, when the engine has evaluatePlan
  readonly mustNotAllow?: readonly CallContext[]; // F3; without it F3 is skipped, not counted against ok
  readonly mustNotAllowPlans?: readonly PlanContext[]; // PF3; the same
  /**
   * The names in config.roles. Given: F1 checks that hold.approverRole is one of them.
   * Not given: F1 checks only its shape (1–64 UTF-8 bytes, no lone surrogate, not an Object.prototype member name).
   */
  readonly roles?: readonly string[];
  readonly repeats?: number; // D1; default 5, 2–100
  readonly stubWallClock?: boolean; // D4; default true; false skips D4 (advisory)
  readonly seed?: number; // default 1
  readonly label?: string;
}

/** The generated corpus sizes (§3.3). */
const DEFAULT_CONTEXTS = 200;
const DEFAULT_PLANS = 50;

/** `checkRiskEngine`'s options, checked and filled in (internal). */
export interface RiskEngineInputs {
  readonly contexts: readonly CallContext[];
  readonly plans: readonly PlanContext[];
  readonly mustNotAllow: readonly CallContext[] | undefined;
  readonly mustNotAllowPlans: readonly PlanContext[] | undefined;
  readonly roles: ReadonlySet<string> | undefined;
  readonly repeats: number;
  readonly stubWallClock: boolean;
  readonly seed: number;
  readonly label: string | undefined;
}

const RISK_ENGINE_OPTIONS = ['contexts', 'plans', 'mustNotAllow', 'mustNotAllowPlans', 'roles', 'repeats', 'stubWallClock', 'seed', 'label'];

/** Check `checkRiskEngine`'s options and fill in the defaults (internal). Throws `MCPack: …` naming an invalid one. */
export function readRiskEngineOptions(options: unknown): RiskEngineInputs {
  const o = readOptionsRecord(options, 'checkRiskEngine', RISK_ENGINE_OPTIONS);
  const seed = seedOption(o.seed);
  const calls = (name: string): CallContext[] | undefined =>
    arrayOption(o[name], name)?.map((c, i) => makeCallContext(c, `options.${name}[${i}]`));
  const plans = (name: string): PlanContext[] | undefined =>
    arrayOption(o[name], name)?.map((p, i) => makePlanContext(p, `options.${name}[${i}]`));
  const roles = arrayOption(
    o.roles,
    'roles',
    "MCPack: options.roles is empty, which would refuse every approver role; leave it out to check only each role's shape.",
  )?.map((role, i) => {
    if (typeof role !== 'string') throw new TypeError(`MCPack: options.roles[${i}] must be a string.`);
    return role;
  });
  return Object.freeze({
    contexts: Object.freeze(calls('contexts') ?? generateCallFields(DEFAULT_CONTEXTS, seed).map((c, i) => makeCallContext(c, `context ${i}`))),
    plans: Object.freeze(plans('plans') ?? generatePlanFields(DEFAULT_PLANS, seed).map((p, i) => makePlanContext(p, `plan ${i}`))),
    mustNotAllow: freezeList(calls('mustNotAllow')),
    mustNotAllowPlans: freezeList(plans('mustNotAllowPlans')),
    roles: roles === undefined ? undefined : new Set(roles),
    repeats: integerOption(o.repeats, 'repeats', 2, 100, 5),
    stubWallClock: booleanOption(o.stubWallClock, 'stubWallClock', true),
    seed,
    label: labelOption(o.label),
  });
}

function freezeList<T>(list: T[] | undefined): readonly T[] | undefined {
  return list === undefined ? undefined : Object.freeze(list);
}
