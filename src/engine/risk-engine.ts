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
 * at 16 rules and 16 scores, with IDs and keys of at most 64 bytes. What
 * well-formed means is {@link readEngineOutput}, which the conformance suite
 * applies too (ADR-004 v1, risk engine rules 4, 6 and 8; 20-05a).
 *
 * The contract types are declared in `src/contracts.ts` (20-14b; contracts
 * draft §1.2) and re-exported here.
 *
 * @since v2.0 (Phase 18)
 */
import { hasLoneSurrogate } from '../canonical.js';
import type { CallContext, Decision, Outcome, PlanContext, RiskEngine, RuleHit, Severity } from '../contracts.js';
import { PERSISTED_LIMITS, RESERVED_RULE_IDS, RESERVED_RULE_PREFIXES } from '../contracts.js';
import { escapeForDisplay } from '../display.js';
import { isPrototypeMemberName } from '../roles.js';
import { isBuiltInRuleEngine, noteEngineHits } from './rule-engine.js';

export type { Outcome, Severity, RuleHit, Limits, Decision, PlanView, CallContext, PlanRequest, PlanContext, RiskEngine } from '../contracts.js';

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
  /**
   * The names in `config.roles` (20-05a): an engine's `hold.approverRole` must
   * be one of them. Empty when none are configured (`allowAll`), so no
   * engine approver role passes. Not given: only the role's shape is checked.
   */
  readonly roles?: ReadonlySet<string> | undefined;
}

/** Default engine timeout. */
export const DEFAULT_ENGINE_TIMEOUT_MS = 5_000;

/**
 * The rule IDs {@link runEngine} fires when an engine fails: a throw or
 * malformed output (`error`), or no answer in time (`timeout`). They are under
 * a reserved prefix (rule 8), so no configured engine can fire them itself;
 * the conformance suite reads a timeout by them (20-05b).
 *
 * @since v2.0 (Phase 20)
 */
export const ENGINE_FAILURE_RULES = Object.freeze({ error: 'engine.error', timeout: 'engine.timeout' } as const);

const OUTCOMES: readonly Outcome[] = ['allow', 'deny', 'hold'];
const SEVERITIES: readonly Severity[] = ['low', 'medium', 'high', 'critical'];

/**
 * The most UTF-8 bytes of a rule hit's `detail` (ADR-004 v1, risk engine rule
 * 4). 2.0 stores no `detail`; the cap keeps a later release free to.
 */
export const ENGINE_DETAIL_BYTES = 1_024;
/** The most UTF-8 bytes of an engine hold's `reason` (rule 4); like `detail`, never stored in 2.0. */
export const ENGINE_HOLD_REASON_BYTES = 256;

const RESERVED_PREFIX_SET: ReadonlySet<string> = new Set(RESERVED_RULE_PREFIXES);
const RESERVED_ID_SET: ReadonlySet<string> = new Set(RESERVED_RULE_IDS);

/**
 * True when `id` is one of MCPack's own rule IDs (ADR-004 v1, risk engine
 * rule 8): it equals an entry of `RESERVED_RULE_PREFIXES`, starts with one
 * followed by `.`, or equals an entry of `RESERVED_RULE_IDS`. No prefix holds
 * a dot, so the part before the first dot decides the prefix. The lists are
 * copied at load, so a change to the exported arrays changes nothing here.
 *
 * @since v2.0 (Phase 20)
 */
export function isReservedRuleId(id: string): boolean {
  const dot = id.indexOf('.');
  return RESERVED_PREFIX_SET.has(dot === -1 ? id : id.slice(0, dot)) || RESERVED_ID_SET.has(id);
}

/**
 * Why engine output isn't well-formed: fixed texts that never quote the
 * output, so a report or a log line may carry them.
 *
 * @since v2.0 (Phase 20)
 */
export const ENGINE_OUTPUT_PROBLEMS = Object.freeze({
  notObject: 'the output is not an object',
  outcome: "outcome is not 'allow', 'deny' or 'hold'",
  rulesFired: 'rulesFired is not an array',
  ruleId: 'a rule ID is not a string of 1 to 64 UTF-8 bytes without a lone surrogate',
  reservedRuleId: "a rule ID is one of MCPack's reserved rule IDs, or under a reserved prefix",
  severity: "a severity is not 'low', 'medium', 'high' or 'critical'",
  detail: 'a detail is not a string of at most 1,024 UTF-8 bytes without a lone surrogate',
  scores: 'scores is not an object',
  scoreKey: 'a score key is not a string of 1 to 64 UTF-8 bytes without a lone surrogate',
  scoreValue: 'a score is not a finite number',
  hold: 'hold is not an object',
  holdReason: 'hold.reason is not a string of at most 256 UTF-8 bytes without a lone surrogate',
  approverRole:
    'hold.approverRole is not a string of 1 to 64 UTF-8 bytes, without a lone surrogate, that is not an Object.prototype member name',
  approverRoleNotConfigured: 'hold.approverRole is not one of the configured roles',
  // The response hook's own (readResponseOutput).
  decides: 'outcome or hold is present, and the call already ran',
  tooManyRules: 'rulesFired has more than 256 rules',
  tooManyScores: 'scores has more than 256 names',
  negativeScore: 'a score is below 0',
  unreadable: 'reading the output threw',
} as const);

/** @since v2.0 (Phase 20) */
export type EngineOutputProblem = (typeof ENGINE_OUTPUT_PROBLEMS)[keyof typeof ENGINE_OUTPUT_PROBLEMS];

/**
 * Engine output as {@link readEngineOutput} read it, each field once, before
 * core caps it: `rules` in the engine's order, `scores` in sorted key order,
 * and `hold` only for outcome `'hold'` (absent when the engine gave none).
 *
 * @since v2.0 (Phase 20)
 */
export interface EngineOutput {
  readonly outcome: Outcome;
  readonly rules: readonly RuleHit[];
  readonly scores: readonly (readonly [string, number])[];
  readonly hold?: { readonly reason?: string; readonly approverRole?: string };
}

/** @since v2.0 (Phase 20) */
export type EngineOutputReading =
  | { readonly ok: true; readonly output: EngineOutput }
  | { readonly ok: false; readonly problem: EngineOutputProblem };

class EngineFault extends Error {}

/** A string of `min` to `max` UTF-8 bytes with no lone surrogate. */
function textOk(value: unknown, min: number, max: number): value is string {
  if (typeof value !== 'string' || value.length < min) return false;
  // Each UTF-16 unit is at least one UTF-8 byte: a longer string is over the cap without counting.
  if (value.length > max) return false;
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= min && bytes <= max && !hasLoneSurrogate(value);
}

function idOk(id: unknown): id is string {
  return textOk(id, 1, PERSISTED_LIMITS.ruleIdBytes);
}

/** A refusal of the output: throws out of the reading, never past {@link readEngineOutput}. */
class Malformed extends Error {
  constructor(readonly problem: EngineOutputProblem) {
    super(problem);
  }
}

function refuse(problem: EngineOutputProblem): never {
  throw new Malformed(problem);
}

/** One rule hit, each field read once. */
function readHit(hit: unknown, builtIn: boolean): RuleHit {
  if (typeof hit !== 'object' || hit === null) refuse(ENGINE_OUTPUT_PROBLEMS.ruleId);
  const { id, severity, detail } = hit as Partial<RuleHit>;
  if (!idOk(id)) refuse(ENGINE_OUTPUT_PROBLEMS.ruleId);
  // Rule 8: core's own IDs; the built-in rule engine is core's own and fires them by design.
  if (!builtIn && isReservedRuleId(id)) refuse(ENGINE_OUTPUT_PROBLEMS.reservedRuleId);
  if (severity !== undefined && !SEVERITIES.includes(severity)) refuse(ENGINE_OUTPUT_PROBLEMS.severity);
  if (detail !== undefined && !textOk(detail, 0, ENGINE_DETAIL_BYTES)) refuse(ENGINE_OUTPUT_PROBLEMS.detail);
  return Object.freeze({ id, ...(severity ? { severity } : {}), ...(detail !== undefined ? { detail } : {}) });
}

/** `rulesFired`, each hit read once; more than `most` are refused before any is read. */
function readRules(rawRules: unknown, builtIn: boolean, most = Infinity): RuleHit[] {
  if (!Array.isArray(rawRules)) refuse(ENGINE_OUTPUT_PROBLEMS.rulesFired);
  const rules: RuleHit[] = [];
  const count = rawRules.length;
  if (count > most) refuse(ENGINE_OUTPUT_PROBLEMS.tooManyRules);
  for (let i = 0; i < count; i += 1) rules.push(readHit(rawRules[i], builtIn));
  return rules;
}

/** `scores` in sorted key order, each read once; more than `most` are refused before any is read. */
function readScores(rawScores: unknown, most = Infinity): [string, number][] {
  if (typeof rawScores !== 'object' || rawScores === null || Array.isArray(rawScores)) refuse(ENGINE_OUTPUT_PROBLEMS.scores);
  const scores: [string, number][] = [];
  const keys = Object.keys(rawScores);
  if (keys.length > most) refuse(ENGINE_OUTPUT_PROBLEMS.tooManyScores);
  for (const key of keys.sort()) {
    if (!idOk(key)) refuse(ENGINE_OUTPUT_PROBLEMS.scoreKey);
    const v: unknown = (rawScores as Record<string, unknown>)[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) refuse(ENGINE_OUTPUT_PROBLEMS.scoreValue);
    scores.push([key, v]);
  }
  return scores;
}

/** What a reading that threw says: a getter or a proxy trap that throws makes the output malformed too. */
function malformed(error: unknown): { readonly ok: false; readonly problem: EngineOutputProblem } {
  return { ok: false, problem: error instanceof Malformed ? error.problem : ENGINE_OUTPUT_PROBLEMS.unreadable };
}

/** With outcome 'hold': the engine's hold, each field read once. */
function readHold(rawHold: unknown, roles: ReadonlySet<string> | undefined): EngineOutput['hold'] {
  if (rawHold === undefined) return undefined;
  if (typeof rawHold !== 'object' || rawHold === null || Array.isArray(rawHold)) refuse(ENGINE_OUTPUT_PROBLEMS.hold);
  const { reason, approverRole } = rawHold as Partial<NonNullable<Decision['hold']>>;
  if (reason !== undefined && !textOk(reason, 0, ENGINE_HOLD_REASON_BYTES)) refuse(ENGINE_OUTPUT_PROBLEMS.holdReason);
  if (approverRole !== undefined) {
    // The shape of a role name in config.roles (src/roles.ts), so the check holds without the roles too.
    if (!textOk(approverRole, 1, PERSISTED_LIMITS.roleBytes) || isPrototypeMemberName(approverRole)) {
      refuse(ENGINE_OUTPUT_PROBLEMS.approverRole);
    }
    if (roles !== undefined && !roles.has(approverRole)) refuse(ENGINE_OUTPUT_PROBLEMS.approverRoleNotConfigured);
  }
  return Object.freeze({ ...(reason !== undefined ? { reason } : {}), ...(approverRole !== undefined ? { approverRole } : {}) });
}

/**
 * Read an engine's raw output by ADR-004 v1's risk engine rule 4: the one
 * output check, which {@link runEngine} applies to every engine and the
 * conformance suite's F1 applies to raw output. Every field is read exactly
 * once into a local and only the locals are returned, so an engine object
 * with getters can't pass the check and then hand back something else
 * (R1-A-10). Never throws.
 *
 * - `engine` decides rule 8's one exemption: an engine `createRuleEngine`
 *   made may fire reserved rule IDs. Every other rule applies to it.
 * - `roles`: the names in `config.roles`; `hold.approverRole` must be one.
 *   Without them, only the role's shape is checked.
 *
 * It doesn't cap or change the output: an `allow` with a `critical` hit and
 * output over 16 rules or 16 scores are well-formed, and core maps them.
 *
 * @since v2.0 (Phase 20)
 */
export function readEngineOutput(raw: unknown, engine: RiskEngine, roles?: ReadonlySet<string>): EngineOutputReading {
  try {
    if (typeof raw !== 'object' || raw === null) refuse(ENGINE_OUTPUT_PROBLEMS.notObject);
    const { outcome, rulesFired: rawRules, scores: rawScores, hold: rawHold } = raw as Partial<Decision>;
    if (!OUTCOMES.includes(outcome as Outcome)) refuse(ENGINE_OUTPUT_PROBLEMS.outcome);
    const rules = readRules(rawRules, isBuiltInRuleEngine(engine));
    const scores = readScores(rawScores);
    const hold = outcome === 'hold' ? readHold(rawHold, roles) : undefined;
    return {
      ok: true,
      output: Object.freeze({ outcome: outcome as Outcome, rules, scores, ...(hold !== undefined ? { hold } : {}) }),
    };
  } catch (error: unknown) {
    return malformed(error);
  }
}

/** The most rules, and the most scores, a hook's output may have [DOCUMENTED] (docs/contracts.md §3.5): 2.x may raise it. */
export const RESPONSE_OUTPUT_ENTRIES = 256;

/** @since v2.0 (Phase 21) */
export type ResponseOutputReading =
  | { readonly ok: true; readonly output: Pick<EngineOutput, 'rules' | 'scores'> }
  | { readonly ok: false; readonly problem: EngineOutputProblem };

/**
 * Read what a response hook returned, as {@link readEngineOutput} reads a decision, with three differences
 * (docs/contracts.md §3.5): an `outcome` or a `hold` is malformed, a score below 0 is malformed, and so are more than
 * {@link RESPONSE_OUTPUT_ENTRIES} rules or scores. No engine may use a reserved rule ID here. Never throws.
 *
 * @since v2.0 (Phase 21)
 */
export function readResponseOutput(raw: unknown): ResponseOutputReading {
  try {
    if (typeof raw !== 'object' || raw === null) refuse(ENGINE_OUTPUT_PROBLEMS.notObject);
    const { outcome, hold, rulesFired, scores: rawScores } = raw as Partial<Decision>;
    if (outcome !== undefined || hold !== undefined) refuse(ENGINE_OUTPUT_PROBLEMS.decides);
    const rules = readRules(rulesFired, false, RESPONSE_OUTPUT_ENTRIES);
    const scores = readScores(rawScores, RESPONSE_OUTPUT_ENTRIES);
    if (scores.some(([, value]) => value < 0)) refuse(ENGINE_OUTPUT_PROBLEMS.negativeScore);
    return { ok: true, output: Object.freeze({ rules, scores }) };
  } catch (error: unknown) {
    return malformed(error);
  }
}

/** The most engine versions {@link logTruncation} remembers; past it, nothing more is logged. */
const TRUNCATION_LOG_LIMIT = 64;
const truncationLogged = new Set<string>();

/** ADR-004 v1, risk engine rule 6: one operator line per engine name@version per process. */
function logTruncation(engine: RiskEngine): void {
  const name = String(engine.name);
  const version = String(engine.version);
  const seen = `${name}@${version}`;
  if (truncationLogged.has(seen) || truncationLogged.size >= TRUNCATION_LOG_LIMIT) return;
  truncationLogged.add(seen);
  console.warn(
    `MCPack: risk engine "${escapeForDisplay(name)}@${escapeForDisplay(version)}" returned more than 16 rules or 16 scores; ` +
      'the extra ones were dropped (critical rules are kept). This is logged once per engine version.',
  );
}

/**
 * Check and cap engine output ({@link readEngineOutput}). Throws EngineFault
 * for anything malformed.
 */
function sanitise(raw: unknown, ctx: CallContext | PlanContext, engine: RiskEngine, roles: ReadonlySet<string> | undefined): Decision {
  const reading = readEngineOutput(raw, engine, roles);
  if (!reading.ok) throw new EngineFault(reading.problem);
  const { outcome: read, rules, scores: entries, hold: given } = reading.output;
  if (rules.length > PERSISTED_LIMITS.rulesFired || entries.length > PERSISTED_LIMITS.scores) logTruncation(engine);
  // A critical hit is checked before truncation, so it is never dropped.
  const critical = rules.filter((r) => r.severity === 'critical');
  let capped = rules.slice(0, PERSISTED_LIMITS.rulesFired);
  if (critical.some((r) => !capped.includes(r))) {
    capped = [...critical, ...rules.filter((r) => r.severity !== 'critical')].slice(0, PERSISTED_LIMITS.rulesFired);
  }
  const scores: Record<string, number> = Object.create(null);
  for (const [key, v] of entries.slice(0, PERSISTED_LIMITS.scores)) scores[key] = v;
  let outcome = read;
  let hold: Decision['hold'];
  if (outcome === 'allow' && critical.length > 0) outcome = 'deny';
  if (outcome === 'hold') {
    hold = Object.freeze({
      reason: given?.reason ?? 'engine',
      ...(given?.approverRole !== undefined ? { approverRole: given.approverRole } : {}),
    });
  }
  const decision: Decision = Object.freeze({
    outcome,
    decisionId: ctx.decisionId,
    policyHash: ctx.policyHash,
    engine: Object.freeze({ name: engine.name, version: engine.version }),
    scores: Object.freeze(scores),
    rulesFired: Object.freeze(capped),
    ...(hold ? { hold } : {}),
  });
  // Every hit as read, before the cap (contracts draft section 4).
  noteEngineHits(decision, rules.map((r) => r.id), capped.map((r) => r.id));
  return decision;
}

function failed(ctx: CallContext | PlanContext, engine: RiskEngine, id: string, options: RunEngineOptions): Decision {
  const outcome = options.failClosed ?? 'deny';
  const decision: Decision = Object.freeze({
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
  noteEngineHits(decision, [id], [id]);
  return decision;
}

/**
 * Run MCPack's own rule engine on a call (P1-6). It never waits and its
 * decisions are well-formed by construction (`createRuleEngine`; its reserved
 * rule IDs are allowed for it alone), so it runs directly, without the timer,
 * the race and the output check of {@link runEngine}; a throw still fails
 * closed the same way. Only for the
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
    return failed(ctx, engine, ENGINE_FAILURE_RULES.error, options);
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
    return sanitise({ outcome: 'allow', scores: {}, rulesFired: [] }, ctx, engine, options.roles);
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
      return failed(ctx, engine, ENGINE_FAILURE_RULES.timeout, options);
    }
    return sanitise(result, ctx, engine, options.roles);
  } catch {
    return failed(ctx, engine, ENGINE_FAILURE_RULES.error, options);
  } finally {
    clearTimeout(timer);
  }
}
