/**
 * The `RiskEngine` contract (ADR-004 decision 3, "Contracts (v0)": `RiskEngine`,
 * `Decision`, `CallContext`, `PlanContext`, `RuleHit`) with the Phase 18
 * changes logged for the ADR-004 revision in Phase 20 (D-18-14, D-18-29,
 * D-18-31): per-tool limits, `measure` for `amount`, `CallContext.target` as
 * an array with `usedInWindow`, and `CallContext.usedInWindow` for a tool
 * without a target.
 *
 * {@link runEngine} is how core calls an engine. It enforces the invariants:
 * a throw, a timeout or malformed output fails closed (deny, or the
 * configured hold); a `critical` rule never maps to allow; outputs are capped
 * at 16 rules and 16 scores, with IDs and keys of at most 64 bytes.
 *
 * @since v2.0 (Phase 18)
 */
import type { Principal } from '../contracts.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { GateMode } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';

/** @since v2.0 (Phase 18) */
export type Outcome = 'allow' | 'deny' | 'hold';
/** @since v2.0 (Phase 18) */
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/**
 * A rule that fired. `detail` is written to evidence only, never to the wire.
 *
 * @since v2.0 (Phase 18)
 */
export interface RuleHit {
  readonly id: string;
  readonly severity?: Severity;
  readonly detail?: string;
}

/**
 * Integer limits; `measure` is in the tool's measure unit.
 *
 * @since v2.0 (Phase 18)
 */
export interface Limits {
  readonly calls?: number;
  readonly measure?: number;
}

/** @since v2.0 (Phase 18) */
export interface Decision {
  readonly outcome: Outcome;
  readonly decisionId: string;
  readonly policyHash: Digest;
  readonly engine: { readonly name: string; readonly version: string };
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit[];
  /** Present when outcome is 'hold'. */
  readonly hold?: { readonly reason: string; readonly approverRole?: string };
}

/**
 * Read-only view of the plan a call runs under; limits and usage per tool (G1).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanView {
  readonly id: string;
  readonly tools: readonly string[];
  readonly limits: Readonly<Record<string, Required<Limits>>>;
  readonly used: Readonly<Record<string, Required<Limits>>>;
  /** Canonical targets per tool; a composite target is its canonical JSON array. */
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly expiresAt: number;
}

/**
 * Everything an engine may look at for one tools/call. Arguments are already
 * strictly validated and canonical.
 *
 * @since v2.0 (Phase 18)
 */
export interface CallContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView;
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  /** One entry per canonical target (per element for an `each` target): its keyed hash and this person's usage of it in the hold window. */
  readonly target?: readonly { readonly hash: KeyedDigest; readonly usedInWindow: number }[];
  /** For a tool without a target: this person's usage of the tool in the hold window (G8). */
  readonly usedInWindow?: number;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * A `declare_intent` request: limits per tool (G1); a composite target is a
 * `string[]`, one per part (D-18-35).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly limits?: Readonly<Record<string, { readonly max_calls?: number; readonly max_measure?: number }>>;
  readonly expires_in_seconds?: number;
  readonly targets?: Readonly<Record<string, readonly (string | readonly string[])[]>>;
}

/** @since v2.0 (Phase 18) */
export interface PlanContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly request: PlanRequest;
  /** Automatic-approval caps from the rulebook, per requested tool. */
  readonly caps: Readonly<Record<string, Required<Limits>>>;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * Scoring adapter. Core runs the role check, static hard rules, plan checks
 * and argument-dependent hard rules first (ADR-003 §1), calls the engine only
 * for a call that passed them, then maps the result to an outcome. Must be
 * deterministic for identical inputs.
 *
 * @since v2.0 (Phase 18)
 */
export interface RiskEngine {
  readonly name: string;
  readonly version: string;
  evaluateCall(ctx: CallContext, signal: AbortSignal): Decision | Promise<Decision>;
  evaluatePlan?(ctx: PlanContext, signal: AbortSignal): Decision | Promise<Decision>;
  /** Phase 21 (v0 placeholder, expected to change): response detectors may only raise a score. */
  evaluateResponse?(
    ctx: CallContext & { readonly result: unknown },
    signal: AbortSignal,
  ):
    | { readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }
    | Promise<{ readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }>;
}

/**
 * How {@link runEngine} fails closed.
 *
 * @since v2.0 (Phase 18)
 */
export interface RunEngineOptions {
  /** Default 5000. */
  readonly timeoutMs?: number;
  /** The outcome on a throw, a timeout or malformed output. Default 'deny'. */
  readonly failClosed?: 'deny' | 'hold';
  /** With `failClosed: 'hold'`, who approves. */
  readonly approverRole?: string;
}

/** Default engine timeout. */
export const DEFAULT_ENGINE_TIMEOUT_MS = 5_000;

const OUTCOMES: readonly Outcome[] = ['allow', 'deny', 'hold'];
const SEVERITIES: readonly Severity[] = ['low', 'medium', 'high', 'critical'];

class EngineFault extends Error {}

function idOk(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && Buffer.byteLength(id, 'utf8') <= PERSISTED_LIMITS.ruleIdBytes;
}

/** One rule hit, each field read once. */
function readHit(hit: unknown): RuleHit {
  if (typeof hit !== 'object' || hit === null) throw new EngineFault('bad rule id');
  const { id, severity, detail } = hit as Partial<RuleHit>;
  if (!idOk(id)) throw new EngineFault('bad rule id');
  if (severity !== undefined && !SEVERITIES.includes(severity)) throw new EngineFault('bad severity');
  if (detail !== undefined && typeof detail !== 'string') throw new EngineFault('bad detail');
  return Object.freeze({ id, ...(severity ? { severity } : {}), ...(detail !== undefined ? { detail } : {}) });
}

/**
 * Validate and cap engine output. Throws EngineFault for anything malformed.
 * Every field is read exactly once into a local and only the locals are used,
 * so an engine object with getters can't pass validation and then hand back
 * something else (R1-A-10).
 */
function sanitise(raw: unknown, ctx: CallContext | PlanContext, engine: RiskEngine): Decision {
  if (typeof raw !== 'object' || raw === null) throw new EngineFault('not an object');
  const { outcome: rawOutcome, rulesFired: rawRules, scores: rawScores, hold: rawHold } = raw as Partial<Decision>;
  if (!OUTCOMES.includes(rawOutcome as Outcome)) throw new EngineFault('bad outcome');
  if (!Array.isArray(rawRules)) throw new EngineFault('bad rulesFired');
  const rules: RuleHit[] = [];
  const count = rawRules.length;
  for (let i = 0; i < count; i += 1) rules.push(readHit(rawRules[i]));
  if (typeof rawScores !== 'object' || rawScores === null || Array.isArray(rawScores)) throw new EngineFault('bad scores');
  const entries: [string, number][] = [];
  for (const key of Object.keys(rawScores).sort()) {
    const v: unknown = (rawScores as Record<string, unknown>)[key];
    if (!idOk(key) || typeof v !== 'number' || !Number.isFinite(v)) throw new EngineFault('bad score');
    entries.push([key, v]);
  }
  // A critical hit is checked before truncation, so it is never dropped.
  const critical = rules.filter((r) => r.severity === 'critical');
  let capped = rules.slice(0, PERSISTED_LIMITS.rulesFired);
  if (critical.some((r) => !capped.includes(r))) {
    capped = [...critical, ...rules.filter((r) => r.severity !== 'critical')].slice(0, PERSISTED_LIMITS.rulesFired);
  }
  const scores: Record<string, number> = Object.create(null);
  for (const [key, v] of entries.slice(0, PERSISTED_LIMITS.scores)) scores[key] = v;
  let outcome = rawOutcome as Outcome;
  let hold: Decision['hold'];
  if (outcome === 'allow' && critical.length > 0) outcome = 'deny';
  if (outcome === 'hold') {
    const { reason, approverRole } = (typeof rawHold === 'object' && rawHold !== null ? rawHold : {}) as Partial<
      NonNullable<Decision['hold']>
    >;
    hold = Object.freeze({
      reason: typeof reason === 'string' ? reason : 'engine',
      ...(typeof approverRole === 'string' ? { approverRole } : {}),
    });
  }
  return Object.freeze({
    outcome,
    decisionId: ctx.decisionId,
    policyHash: ctx.policyHash,
    engine: Object.freeze({ name: engine.name, version: engine.version }),
    scores: Object.freeze(scores),
    rulesFired: Object.freeze(capped),
    ...(hold ? { hold } : {}),
  });
}

function failed(ctx: CallContext | PlanContext, engine: RiskEngine, id: string, options: RunEngineOptions): Decision {
  const outcome = options.failClosed ?? 'deny';
  return Object.freeze({
    outcome,
    decisionId: ctx.decisionId,
    policyHash: ctx.policyHash,
    engine: Object.freeze({ name: String(engine.name), version: String(engine.version) }),
    scores: Object.freeze({}),
    rulesFired: Object.freeze([Object.freeze({ id, severity: 'critical' as const })]),
    ...(outcome === 'hold'
      ? { hold: Object.freeze({ reason: 'engine_unavailable', ...(options.approverRole ? { approverRole: options.approverRole } : {}) }) }
      : {}),
  });
}

/**
 * Run MCPack's own rule engine on a call (P1-6). It never waits and its
 * decisions are well-formed by construction (`createRuleEngine`), so it runs
 * directly, without the timer, the race and the output check of
 * {@link runEngine}; a throw still fails closed the same way. Only for the
 * engine `createRuleEngine` builds: a configured `RiskEngine` always runs
 * through {@link runEngine}, with every guard. Never throws.
 *
 * @since v2.0 (Phase 18)
 */
export function runRuleEngine(
  engine: RiskEngine & { evaluateCall(ctx: CallContext, signal?: AbortSignal): Decision },
  ctx: CallContext,
  options: RunEngineOptions = {},
): Decision {
  try {
    return engine.evaluateCall(ctx);
  } catch {
    return failed(ctx, engine, 'engine.error', options);
  }
}

/**
 * Run an engine on a call (`evaluateCall`) or a plan (`evaluatePlan`; an
 * engine without one allows), failing closed. Never throws.
 *
 * @since v2.0 (Phase 18)
 */
export async function runEngine(
  engine: RiskEngine,
  ctx: CallContext | PlanContext,
  options: RunEngineOptions = {},
): Promise<Decision> {
  const isPlan = 'request' in ctx;
  if (isPlan && typeof engine.evaluatePlan !== 'function') {
    return sanitise({ outcome: 'allow', scores: {}, rulesFired: [] }, ctx, engine);
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), options.timeoutMs ?? DEFAULT_ENGINE_TIMEOUT_MS);
  });
  try {
    const run = Promise.resolve().then(() =>
      isPlan
        ? engine.evaluatePlan!(ctx as PlanContext, controller.signal)
        : engine.evaluateCall(ctx as CallContext, controller.signal),
    );
    run.catch(() => undefined);
    const result = await Promise.race([run, timeout]);
    if (result === 'timeout') {
      controller.abort();
      return failed(ctx, engine, 'engine.timeout', options);
    }
    return sanitise(result, ctx, engine);
  } catch {
    return failed(ctx, engine, 'engine.error', options);
  } finally {
    clearTimeout(timer);
  }
}
