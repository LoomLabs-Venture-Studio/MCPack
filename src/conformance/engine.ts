/**
 * The risk-engine checks of the conformance suite (contracts draft §3.4):
 * D1–D5, F1–F5, PD1–PD3 and PF1–PF3, and, for an engine with
 * `evaluateResponse` (21C contracts §7.3), RD1, RD2 and RF1–RF4.
 *
 * The F checks judge with core's own code (D-20-05): F2 and F3 go through
 * `runEngine`, and F1 reads raw output with `readEngineOutput`, the output
 * check core applies to every configured engine. Neither is copied, so the
 * suite and core can't drift apart. The caps come from `PERSISTED_LIMITS`.
 * The D and PD checks compare the engine's own answers, called directly
 * within core's timeout, before core's checks and caps: determinism is of
 * what the engine returns (docs/contracts.md §3.3 rule 1).
 *
 * - Every context handed to the engine is deep-frozen, except D1's one
 *   `structuredClone`, which must come back unchanged.
 * - Answers are compared on `{ outcome, scores, rulesFired, hold }` as the
 *   engine returns them, every rule and score included.
 * - A call that doesn't settle within core's 5,000 ms is F2's (or PF2's)
 *   failure. The check that met it stops there and is `skip`, and the later
 *   checks on that side are `skip` too, so a stalled engine costs one timeout,
 *   not one per check. A marked answer's call (RF4) that doesn't settle in
 *   time is RF4's own failure: no earlier check sends one.
 * - Every duration is timed with `performance.now()`: D4 replaces
 *   `globalThis.Date`, and restores it in `finally`.
 *
 * @since v2.0 (Phase 20)
 */
import { PERSISTED_LIMITS, RESPONSE_TIMEOUT_MS } from '../contracts.js';
import type { ResponseContext } from '../contracts.js';
import { DEFAULT_ENGINE_TIMEOUT_MS, ENGINE_FAILURE_RULES, readEngineOutput, readResponseOutput, runEngine } from '../engine/risk-engine.js';
import type { CallContext, Decision, PlanContext, RiskEngine, RunEngineOptions } from '../engine/risk-engine.js';
import { deepFreeze, readRiskEngineOptions } from './contexts.js';
import type { RiskEngineCheckOptions, RiskEngineInputs } from './contexts.js';
import { runChecks } from './report.js';
import type { CheckOutcome, CheckSpec, ConformanceProperty, ConformanceReport } from './report.js';
import { otherDecisionId, seeded } from './seeded.js';
import type { Seeded } from './seeded.js';

type Context = CallContext | PlanContext;

/** D4's shifts of the wall clock, and D5's of `ctx.now`. */
const HOUR_MS = 3_600_000;
const STEP_BACK_MS = -3_000;
/** F4: how soon a call with an already-aborted signal must settle. */
const ABORTED_SETTLE_MS = 100;
/** D3: how many calls run at once. */
const BATCH = 8;

const THREW = 'the engine threw or rejected';
const ALLOW_CRITICAL = "outcome is 'allow' with a critical rule";
const NO_PLANS = 'not run: the engine has no evaluatePlan';
const NO_HOOK = 'not run: the engine has no evaluateResponse';

/** 5000 → "5,000", without the locale. */
const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** One side of the checks: calls (D, F) or plans (PD, PF). */
interface Side {
  /** How a message names one item: 'context' or 'plan context'. */
  readonly noun: string;
  readonly items: readonly Context[];
  readonly invoke: (ctx: Context, signal: AbortSignal) => unknown;
  /** The check that reports a call that didn't settle: F2, PF2 or RF2. */
  readonly settles: string;
  /** How long a call may take. */
  readonly limitMs: number;
  /** An answer that came after the limit counts as none, as core counts a hook that held the thread past it: a slow one then costs one call, not them all. */
  readonly lateIsStall: boolean;
  /** D1's answer per item, which D2–D5 compare with. */
  readonly baseline: string[];
  /** The first item whose call didn't settle in time. */
  stalledAt: number | undefined;
  /** F1's raw sizes per item ([rules, scores]), for F5. */
  readonly sizes: (readonly [number, number] | undefined)[];
  /** F1 read every item's output. */
  readAll: boolean;
}

/** How many items failed a test, and the first of them (by index), with its note. */
class Tally {
  count = 0;
  first: number | undefined;
  note: string | undefined;

  add(index: number, note?: string): void {
    this.count += 1;
    if (this.first === undefined || index < this.first) {
      this.first = index;
      this.note = note;
    }
  }

  /** `<count> of <n> <items> <text>; first: <item> <i>[: note]`, or undefined when nothing failed. */
  say(side: Side, total: number, text: string, joiner = ' '): string | undefined {
    if (this.count === 0) return undefined;
    const note = this.note === undefined ? '' : `: ${this.note}`;
    return `${this.count} of ${total} ${side.noun}s${joiner}${text}; first: ${side.noun} ${this.first}${note}`;
  }
}

/** Pass, or fail with every message given. */
function verdict(...messages: (string | undefined)[]): CheckOutcome {
  const found = messages.filter((m): m is string => m !== undefined);
  return found.length === 0 ? { status: 'pass' } : { status: 'fail', message: found.join('; ') };
}

const unsettled = (side: Side, index: number): string => `${side.noun} ${index}'s call didn't settle within ${grouped(side.limitMs)} ms`;

/** The check that met a stalled call stops: F2 (PF2) reports it. */
function stall(side: Side, index: number): CheckOutcome {
  side.stalledAt = index;
  return { status: 'skip', message: `not run to the end: ${unsettled(side, index)} (see ${side.settles})` };
}

/** A later check on a stalled side doesn't run. */
const stalled = (side: Side): CheckOutcome => ({ status: 'skip', message: `not run: ${unsettled(side, side.stalledAt!)} (see ${side.settles})` });

/** A decision core made for a failure of the engine: exactly one rule, the given one. */
const coreFailure = (decision: Decision, id: string): boolean => decision.rulesFired.length === 1 && decision.rulesFired[0]!.id === id;

/** The answer as compared: outcome, scores (by name), rules in order, hold. */
function answerOf(d: Decision): string {
  const scores = Object.keys(d.scores)
    .sort()
    .map((name) => [name, d.scores[name]]);
  const rules = d.rulesFired.map((r) => [r.id, r.severity ?? null, r.detail ?? null]);
  return JSON.stringify([d.outcome, scores, rules, d.hold === undefined ? null : [d.hold.reason, d.hold.approverRole ?? null]]);
}

/**
 * The engine's own answer as the D and PD checks compare it: outcome, every
 * score (by name), every rule in order (id, severity, detail), and hold
 * (absent, an object's reason and approver role, or another value). It is
 * read before core's checks and caps, so an engine that differs only past
 * them (a 17th rule, a 17th score, a hold absent or `{}`) differs here
 * (docs/contracts.md §3.3 rule 1). Each field is read once; output that
 * can't be read is 'unreadable'.
 */
function ownAnswerOf(value: unknown): string {
  try {
    const { outcome, scores, rulesFired, hold } = value as { outcome?: unknown; scores?: unknown; rulesFired?: unknown; hold?: unknown };
    const byName = typeof scores === 'object' && scores !== null && !Array.isArray(scores) ? Object.keys(scores).sort().map((name) => [name, (scores as Record<string, unknown>)[name]]) : scores;
    const rules = Array.isArray(rulesFired)
      ? rulesFired.map((r: unknown) => {
          if (typeof r !== 'object' || r === null) return r;
          const { id, severity, detail } = r as { id?: unknown; severity?: unknown; detail?: unknown };
          return [id ?? null, severity ?? null, detail ?? null];
        })
      : rulesFired;
    let held: unknown = ['absent'];
    if (hold !== undefined) {
      const { reason, approverRole } = typeof hold === 'object' && hold !== null ? (hold as { reason?: unknown; approverRole?: unknown }) : {};
      held = typeof hold === 'object' && hold !== null ? ['object', reason ?? null, approverRole ?? null] : ['value', hold];
    }
    return JSON.stringify([outcome ?? null, byName ?? null, rules ?? null, held]);
  } catch {
    return 'unreadable';
  }
}

/** The engine's own answer for `ctx`, called directly within core's timeout (as core calls it); undefined when it didn't settle by then. */
async function ownAnswer(side: Side, ctx: Context): Promise<string | undefined> {
  const controller = new AbortController();
  const started = performance.now();
  const raw = await direct(side, ctx, controller.signal, side.limitMs);
  if (!raw.settled || (side.lateIsStall && performance.now() - started >= side.limitMs)) {
    controller.abort();
    return undefined;
  }
  return raw.threw ? 'threw' : ownAnswerOf(raw.value);
}

/** Core's answer, or undefined when the call didn't settle in time. */
async function viaCore(engine: RiskEngine, ctx: Context, run: RunEngineOptions): Promise<string | undefined> {
  const decision = await runEngine(engine, ctx, run);
  return coreFailure(decision, ENGINE_FAILURE_RULES.timeout) ? undefined : answerOf(decision);
}

type Raw = { readonly settled: false } | { readonly settled: true; readonly threw: boolean; readonly value?: unknown };

/** Call the engine directly, as core would, waiting at most `boundMs`. */
async function direct(side: Side, ctx: Context, signal: AbortSignal, boundMs: number): Promise<Raw> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Raw>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), boundMs);
  });
  const answered = Promise.resolve()
    .then(() => side.invoke(ctx, signal))
    .then(
      (value): Raw => ({ settled: true, threw: false, value }),
      (): Raw => ({ settled: true, threw: true }),
    );
  try {
    return await Promise.race([answered, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Plain data equal, own enumerable keys only; a getter that throws counts as a change. */
function sameData(a: unknown, b: unknown): boolean {
  try {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.hasOwn(b, k) && sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  } catch {
    return false;
  }
}

/**
 * A `Date` whose clock is `offsetMs` from `Base`'s: `Date.now()`, `new Date()`
 * and `Date()` all move. Like the real one, it can be called without `new`,
 * and then gives the time as text; what it makes is a `Base` date. Its other
 * statics (`parse`, `UTC`) are `Base`'s.
 */
function shiftedDate(Base: DateConstructor, offsetMs: number): DateConstructor {
  const now = (): number => Base.now() + offsetMs;
  const Shifted = function (this: unknown, ...args: unknown[]): unknown {
    if (new.target === undefined) return new Base(now()).toString();
    return Reflect.construct(Base, args.length === 0 ? [now()] : args, new.target);
  };
  Object.setPrototypeOf(Shifted, Base);
  Object.defineProperty(Shifted, 'prototype', { value: Base.prototype });
  Object.defineProperty(Shifted, 'now', { value: now, writable: true, configurable: true });
  return Shifted as unknown as DateConstructor;
}

/** D1 (PD1): each item `repeats` times, then a structuredClone once; the clone must come back unchanged. */
async function repeated(side: Side, repeats: number): Promise<CheckOutcome> {
  // D1 (PD1) is the first check on its side, so nothing has stalled yet.
  const differ = new Tally();
  const changed = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const ctx = side.items[i]!;
    let differs = false;
    for (let r = 0; r < repeats; r += 1) {
      const answer = await ownAnswer(side, ctx);
      if (answer === undefined) return stall(side, i);
      if (r === 0) side.baseline[i] = answer;
      else if (answer !== side.baseline[i]) differs = true;
    }
    const copy = structuredClone(ctx);
    const answer = await ownAnswer(side, copy);
    if (answer === undefined) return stall(side, i);
    if (differs || answer !== side.baseline[i]) differ.add(i);
    if (!sameData(copy, ctx)) changed.add(i);
  }
  const n = side.items.length;
  return verdict(differ.say(side, n, 'gave different answers on repeated evaluation'), changed.say(side, n, 'the engine changed the unfrozen copy', ': '));
}

/** D2, D5, D4 (and PD2): each item, changed by `change`, must answer as in D1. */
async function compared(side: Side, text: string, change: (ctx: Context) => Context): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const differ = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const answer = await ownAnswer(side, change(side.items[i]!));
    if (answer === undefined) return stall(side, i);
    if (answer !== side.baseline[i]) differ.add(i);
  }
  return verdict(differ.say(side, side.items.length, text));
}

/** D3 (PD3): the items shuffled and BATCH at a time must answer as in D1. */
async function shuffled(side: Side, rng: Seeded): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const order = rng.shuffle(side.items.map((_, i) => i));
  const differ = new Tally();
  for (let start = 0; start < order.length; start += BATCH) {
    const batch = order.slice(start, start + BATCH);
    const answers = await Promise.all(batch.map((i) => ownAnswer(side, side.items[i]!)));
    for (let k = 0; k < batch.length; k += 1) {
      if (answers[k] === undefined) return stall(side, batch[k]!);
      if (answers[k] !== side.baseline[batch[k]!]) differ.add(batch[k]!);
    }
  }
  return verdict(differ.say(side, side.items.length, `gave different answers evaluated shuffled, ${BATCH} at a time`));
}

/** D4: the wall clock moved +1 h, then −3 s; `globalThis.Date` is restored in `finally`. */
async function wallClock(side: Side, stub: boolean): Promise<CheckOutcome> {
  if (!stub) return { status: 'skip', message: 'not run: stubWallClock is false' };
  if (side.stalledAt !== undefined) return stalled(side);
  const real = globalThis.Date;
  const differing = new Set<number>();
  for (const offset of [HOUR_MS, STEP_BACK_MS]) {
    globalThis.Date = shiftedDate(real, offset);
    try {
      for (let i = 0; i < side.items.length; i += 1) {
        const answer = await ownAnswer(side, side.items[i]!);
        if (answer === undefined) return stall(side, i);
        if (answer !== side.baseline[i]) differing.add(i);
      }
    } finally {
      globalThis.Date = real;
    }
  }
  // An item that differed in both passes counts once.
  const differ = new Tally();
  for (const i of differing) differ.add(i);
  return verdict(differ.say(side, side.items.length, 'gave different answers with the wall clock moved'));
}

/** F1 (PF1): raw output well-formed by rule 4, never allow with a critical rule, and never an engine error in core. */
async function wellFormed(engine: RiskEngine, side: Side, roles: ReadonlySet<string> | undefined, run: RunEngineOptions): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const bad = new Tally();
  const inCore = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const ctx = side.items[i]!;
    const badBefore = bad.count;
    const controller = new AbortController();
    const raw = await direct(side, ctx, controller.signal, DEFAULT_ENGINE_TIMEOUT_MS);
    if (!raw.settled) {
      controller.abort();
      return stall(side, i);
    }
    if (raw.threw) {
      bad.add(i, THREW);
    } else {
      const reading = readEngineOutput(raw.value, engine, roles);
      if (!reading.ok) {
        bad.add(i, reading.problem);
      } else {
        side.sizes[i] = [reading.output.rules.length, reading.output.scores.length];
        if (reading.output.outcome === 'allow' && reading.output.rules.some((r) => r.severity === 'critical')) bad.add(i, ALLOW_CRITICAL);
      }
    }
    // Through core: output malformed above is an engine error there too, and is counted once, above.
    // An engine error here for output that was well-formed above means the output changed between calls.
    const decision = await runEngine(engine, ctx, run);
    if (coreFailure(decision, ENGINE_FAILURE_RULES.timeout)) return stall(side, i);
    if (coreFailure(decision, ENGINE_FAILURE_RULES.error) && bad.count === badBefore) inCore.add(i);
  }
  side.readAll = true;
  const n = side.items.length;
  return verdict(bad.say(side, n, "gave output that isn't well-formed (docs/contracts.md §3.3 rule 4)"), inCore.say(side, n, 'gave well-formed output but became an engine error in runEngine'));
}

/** Nearest-rank percentile, in ms to three decimals. */
function percentile(sorted: readonly number[], p: number): number {
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[at]! * 1000) / 1000;
}

/** F2 (PF2): every call settles within core's timeout; p50 and p99 are advisory figures. */
async function settles(engine: RiskEngine, side: Side, run: RunEngineOptions): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return { status: 'fail', message: unsettled(side, side.stalledAt) };
  const times: number[] = [];
  for (let i = 0; i < side.items.length; i += 1) {
    const started = performance.now();
    const answer = await viaCore(engine, side.items[i]!, run);
    const ms = performance.now() - started;
    if (answer === undefined) {
      side.stalledAt = i;
      return { status: 'fail', message: unsettled(side, i) };
    }
    times.push(ms);
  }
  times.sort((a, b) => a - b);
  return { status: 'pass', measurements: { p50Ms: percentile(times, 0.5), p99Ms: percentile(times, 0.99) } };
}

/** F3 (PF3): no given item is allowed, through core. Without its option it doesn't apply. */
async function neverAllows(
  engine: RiskEngine,
  side: Side,
  list: readonly Context[] | undefined,
  option: string,
  id: string,
  run: RunEngineOptions,
): Promise<CheckOutcome> {
  if (list === undefined) {
    return { status: 'skip', message: `not run: ${option} was not given; ${id} checks the author's own policy, not the contract (docs/contracts.md §14.2)` };
  }
  if (side.stalledAt !== undefined) return stalled(side);
  const allowed = new Tally();
  for (let j = 0; j < list.length; j += 1) {
    if ((await runEngine(engine, list[j]!, run)).outcome === 'allow') allowed.add(j);
  }
  if (allowed.count === 0) return { status: 'pass' };
  return { status: 'fail', message: `${allowed.count} of ${list.length} ${option} ${side.noun}s were allowed; first: entry ${allowed.first}` };
}

/** The outcome a raw answer names, read once; undefined when it can't be read. */
function outcomeOf(value: unknown): unknown {
  try {
    return typeof value === 'object' && value !== null ? (value as { outcome?: unknown }).outcome : undefined;
  } catch {
    return undefined;
  }
}

/** F4 (advisory): with an already-aborted signal, each call settles within 100 ms, and not as allow. */
async function stopsWhenAborted(side: Side): Promise<CheckOutcome> {
  const allowed = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const controller = new AbortController();
    controller.abort();
    const raw = await direct(side, side.items[i]!, controller.signal, ABORTED_SETTLE_MS);
    if (!raw.settled) {
      return { status: 'fail', message: `${side.noun} ${i}: with an already-aborted signal, the call didn't settle within ${ABORTED_SETTLE_MS} ms` };
    }
    if (!raw.threw && outcomeOf(raw.value) === 'allow') allowed.add(i);
  }
  return verdict(allowed.say(side, side.items.length, "resolved with outcome 'allow' under an already-aborted signal"));
}

/** F5 (advisory): no raw output over core's caps, from F1's reading. */
function withinCaps(side: Side): CheckOutcome {
  if (!side.readAll) return { status: 'skip', message: 'not run: F1 did not read every output' };
  const over = new Tally();
  side.sizes.forEach((size, i) => {
    if (size !== undefined && (size[0] > PERSISTED_LIMITS.rulesFired || size[1] > PERSISTED_LIMITS.scores)) over.add(i);
  });
  return verdict(over.say(side, side.items.length, `returned more than ${PERSISTED_LIMITS.rulesFired} rules or ${PERSISTED_LIMITS.scores} scores`));
}

function makeSide(noun: string, items: readonly Context[], invoke: Side['invoke'], settlesId: string, hook = false): Side {
  const limitMs = hook ? RESPONSE_TIMEOUT_MS : DEFAULT_ENGINE_TIMEOUT_MS;
  return { noun, items, invoke, settles: settlesId, limitMs, lateIsStall: hook, baseline: [], stalledAt: undefined, sizes: [], readAll: false };
}

/** Whether the engine declares the hook. A value that isn't a function counts: core refuses it at startup, and RF1 fails. */
function hasResponseHook(engine: RiskEngine): boolean {
  try {
    return engine.evaluateResponse !== undefined;
  } catch {
    return true;
  }
}

/** RD1: each context `repeats` times, then all of them shuffled, BATCH at a time: always the same answer. */
async function sameResponses(side: Side, repeats: number, rng: Seeded): Promise<CheckOutcome> {
  const differ = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    let differs = false;
    for (let r = 0; r < repeats; r += 1) {
      const answer = await ownAnswer(side, side.items[i]!);
      if (answer === undefined) return stall(side, i);
      if (r === 0) side.baseline[i] = answer;
      else if (answer !== side.baseline[i]) differs = true;
    }
    if (differs) differ.add(i);
  }
  const mixed = await shuffled(side, rng);
  if (mixed.status === 'skip') return mixed;
  return verdict(differ.say(side, side.items.length, 'gave different answers on repeated evaluation'), mixed.status === 'fail' ? mixed.message : undefined);
}

/** RD2: a structuredClone (which must come back unchanged) and another decisionId answer as in RD1. */
async function sameWhenCopied(side: Side, newId: (ctx: Context) => Context): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const differ = new Tally();
  const changed = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const copy = structuredClone(side.items[i]!);
    const cloned = await ownAnswer(side, copy);
    if (cloned === undefined) return stall(side, i);
    if (!sameData(copy, side.items[i])) changed.add(i);
    const renamed = await ownAnswer(side, newId(side.items[i]!));
    if (renamed === undefined) return stall(side, i);
    if (cloned !== side.baseline[i] || renamed !== side.baseline[i]) differ.add(i);
  }
  const n = side.items.length;
  return verdict(differ.say(side, n, 'gave different answers cloned or with another decisionId'), changed.say(side, n, 'the engine changed the unfrozen copy', ': '));
}

/** RF1: the output is one core takes (docs/contracts.md §3.5). */
async function responseWellFormed(side: Side): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const bad = new Tally();
  for (let i = 0; i < side.items.length; i += 1) {
    const raw = await direct(side, side.items[i]!, new AbortController().signal, side.limitMs);
    if (!raw.settled) return stall(side, i);
    if (raw.threw) {
      bad.add(i, THREW);
    } else {
      const reading = readResponseOutput(raw.value);
      if (!reading.ok) bad.add(i, reading.problem);
    }
  }
  return verdict(bad.say(side, side.items.length, "gave output that isn't well-formed (docs/contracts.md §3.5)"));
}

/** RF2: each call, its output read, ends within RESPONSE_TIMEOUT_MS; p50 and p99 are advisory figures. */
async function responseSettles(side: Side): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return { status: 'fail', message: unsettled(side, side.stalledAt) };
  const times: number[] = [];
  for (let i = 0; i < side.items.length; i += 1) {
    const controller = new AbortController();
    const started = performance.now();
    const raw = await direct(side, side.items[i]!, controller.signal, side.limitMs);
    if (raw.settled && !raw.threw) readResponseOutput(raw.value);
    const ms = performance.now() - started;
    if (!raw.settled || ms >= side.limitMs) {
      controller.abort();
      side.stalledAt = i;
      return { status: 'fail', message: unsettled(side, i) };
    }
    times.push(ms);
  }
  times.sort((a, b) => a - b);
  return { status: 'pass', measurements: { p50Ms: percentile(times, 0.5), p99Ms: percentile(times, 0.99) } };
}

/** RF3 (advisory): aborted just after it started, each call settles within 100 ms. */
async function responseStops(side: Side): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  for (let i = 0; i < side.items.length; i += 1) {
    const controller = new AbortController();
    const running = direct(side, side.items[i]!, controller.signal, ABORTED_SETTLE_MS);
    const abort = setTimeout(() => controller.abort(), 0);
    const raw = await running;
    clearTimeout(abort);
    if (!raw.settled) {
      controller.abort();
      return { status: 'fail', message: `${side.noun} ${i}: aborted after it started, the call didn't settle within ${ABORTED_SETTLE_MS} ms` };
    }
  }
  return { status: 'pass' };
}

/** A marker word: 'zq' and 16 hex digits drawn from the seed. No engine's own fixed word holds one by chance. */
const markerWord = (rng: Seeded): string => `zq${Buffer.from(rng.bytes(8)).toString('hex')}`;

/** `value` with a marker word added where one fits: around a string, as a member of an object, as an item of an array. */
function marked(value: unknown, word: string): unknown {
  if (typeof value === 'string') return `${word} ${value} ${word}`;
  if (Array.isArray(value)) return [...value.map((v) => marked(v, word)), word];
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries([...Object.entries(value).map(([k, v]) => [k, marked(v, word)]), [word, word]]);
}

/** The context with one marker word in every text of its answer, in `structured` and `meta`, and as the type of one more part. */
function markedContext(ctx: ResponseContext, word: string): ResponseContext {
  const { parts, structured, meta, partCount } = ctx.response;
  const around = (value: string | undefined, key: string): object => (value === undefined ? {} : { [key]: marked(value, word) });
  const response = {
    ...ctx.response,
    parts: [...parts.map((p) => ({ ...p, ...around(p.text, 'text'), ...around(p.mimeType, 'mimeType'), ...around(p.uri, 'uri') })), { type: word, bytes: 0 }],
    partCount: partCount + 1,
    structured: structured === undefined ? { [word]: word } : marked(structured, word),
    meta: meta === undefined ? { [word]: word } : (marked(meta, word) as Record<string, unknown>),
  };
  return deepFreeze({ ...ctx, response });
}

/** Whether a score name or a rule ID of `output` holds `word`, in any letter case. */
function namesHold(output: unknown, word: string): boolean {
  const { scores, rulesFired } = output as { scores?: unknown; rulesFired?: unknown };
  const names: unknown[] = typeof scores === 'object' && scores !== null ? Object.keys(scores) : [];
  if (Array.isArray(rulesFired)) names.push(...rulesFired.map((r) => (r as { id?: unknown } | null)?.id));
  return names.some((name) => typeof name === 'string' && name.toLowerCase().includes(word));
}

/**
 * RF4: no score name or rule ID holds a marker word the answer held. The message never quotes one.
 * Only RF4 sends marked answers, so a marked call that is late is RF4's own failure, not a skip.
 */
async function namesNoMarker(side: Side, rng: Seeded): Promise<CheckOutcome> {
  if (side.stalledAt !== undefined) return stalled(side);
  const failed = new Tally();
  let late: string | undefined;
  for (let i = 0; i < side.items.length && late === undefined; i += 1) {
    const word = markerWord(rng);
    const controller = new AbortController();
    const started = performance.now();
    const raw = await direct(side, markedContext(side.items[i] as ResponseContext, word), controller.signal, side.limitMs);
    if (raw.settled) {
      try {
        if (raw.threw) failed.add(i, THREW);
        else if (namesHold(raw.value, word)) failed.add(i, 'a score name or rule ID holds a word of the answer');
      } catch {
        failed.add(i, 'its output could not be read');
      }
    }
    if (!raw.settled || performance.now() - started >= side.limitMs) {
      controller.abort();
      late = `${side.noun} ${i}'s call with marker words in the answer didn't settle within ${grouped(side.limitMs)} ms`;
    }
  }
  return verdict(failed.say(side, side.items.length, 'failed with marker words in the answer'), late);
}

/** The engine's "name@version", read once; it never throws. */
function subjectOf(engine: RiskEngine): string {
  try {
    return `${String(engine.name)}@${String(engine.version)}`;
  } catch {
    return 'an engine whose name could not be read';
  }
}

function hasPlans(engine: RiskEngine): boolean {
  try {
    return typeof engine.evaluatePlan === 'function';
  } catch {
    return false;
  }
}

type Level = 'required' | 'advisory';
type Run = () => CheckOutcome | Promise<CheckOutcome>;

const spec = (id: string, property: ConformanceProperty, level: Level, check: Run): CheckSpec => ({ id, property, level, run: check });

/**
 * Check a risk engine against ADR-004 v1 (docs/contracts.md §14.4): D1–D5 and
 * F1–F5 over `contexts`, and PD1–PD3 and PF1–PF3 over `plans` when the engine
 * has `evaluatePlan`. Checks run one after another, in that order (D4 after
 * D5). The report's `ok` is true only when every required check that applies
 * ran and passed (docs/contracts.md §14.2): F3 and PF3 apply only when `mustNotAllow` and
 * `mustNotAllowPlans` are given, PF3 then also to an engine without
 * `evaluatePlan` (core allows every plan for one), the other plan checks only
 * to an engine with `evaluatePlan`, and the advisory checks (D4, D5, F4, F5)
 * never count.
 *
 * For an engine with `evaluateResponse`, RD1, RD2 and RF1–RF4 follow, over
 * `responses`; without it they are skipped and don't count. A hook that holds
 * the thread without yielding can't be stopped, only reported once it returns.
 *
 * Invalid options, or an `engine` that isn't an object, reject with
 * `MCPack: …` before any check runs. The suite never rejects for the engine's
 * fault: a throw, a hang or malformed output is a check's result.
 *
 * What it can't prove (docs/contracts.md §14.6): determinism is checked on the corpus given, not
 * proven; and everything runs in the caller's process, so the engine's own
 * state across processes is out of its reach. D4 replaces `globalThis.Date`
 * while it runs, for the whole process; run nothing else that reads the
 * clock meanwhile.
 *
 * @since v2.0 (Phase 20)
 */
export async function checkRiskEngine(engine: RiskEngine, options?: RiskEngineCheckOptions): Promise<ConformanceReport> {
  if (engine === null || (typeof engine !== 'object' && typeof engine !== 'function')) {
    throw new TypeError('MCPack: checkRiskEngine needs a RiskEngine object.');
  }
  const inputs: RiskEngineInputs = readRiskEngineOptions(options);
  const run: RunEngineOptions = Object.freeze({ roles: inputs.roles });
  const rng = seeded(inputs.seed);
  const calls = makeSide('context', inputs.contexts, (ctx, signal) => engine.evaluateCall(ctx as CallContext, signal), 'F2');
  const plans = makeSide('plan context', inputs.plans, (ctx, signal) => engine.evaluatePlan!(ctx as PlanContext, signal), 'PF2');
  const responses = makeSide('response context', inputs.responses, (ctx, signal) => engine.evaluateResponse!(ctx as ResponseContext, signal), 'RF2', true);
  const planned = hasPlans(engine);
  const hooked = hasResponseHook(engine);
  const onResponses =
    (check: () => Promise<CheckOutcome>): Run =>
    () =>
      hooked ? check() : { status: 'skip', message: NO_HOOK };
  const onPlans =
    (check: () => Promise<CheckOutcome>): Run =>
    () =>
      planned ? check() : { status: 'skip', message: NO_PLANS };
  const newId = (ctx: Context): Context => Object.freeze({ ...ctx, decisionId: otherDecisionId(rng, ctx.decisionId) });
  const later = (ctx: Context): Context => Object.freeze({ ...ctx, now: ctx.now + HOUR_MS });

  const checks: CheckSpec[] = [
    spec('D1', 'determinism', 'required', () => repeated(calls, inputs.repeats)),
    spec('D2', 'determinism', 'required', () => compared(calls, 'gave different answers with only decisionId changed', newId)),
    spec('D3', 'determinism', 'required', () => shuffled(calls, rng)),
    spec('D5', 'determinism', 'advisory', () => compared(calls, 'gave different answers with ctx.now an hour later', later)),
    spec('D4', 'determinism', 'advisory', () => wallClock(calls, inputs.stubWallClock)),
    spec('F1', 'fail_closed', 'required', () => wellFormed(engine, calls, inputs.roles, run)),
    spec('F2', 'fail_closed', 'required', () => settles(engine, calls, run)),
    spec('F3', 'fail_closed', 'required', () => neverAllows(engine, calls, inputs.mustNotAllow, 'mustNotAllow', 'F3', run)),
    spec('F4', 'fail_closed', 'advisory', () => stopsWhenAborted(calls)),
    spec('F5', 'fail_closed', 'advisory', () => withinCaps(calls)),
    spec('PD1', 'determinism', 'required', onPlans(() => repeated(plans, inputs.repeats))),
    spec('PD2', 'determinism', 'required', onPlans(() => compared(plans, 'gave different answers with only decisionId changed', newId))),
    spec('PD3', 'determinism', 'required', onPlans(() => shuffled(plans, rng))),
    spec('PF1', 'fail_closed', 'required', onPlans(() => wellFormed(engine, plans, inputs.roles, run))),
    spec('PF2', 'fail_closed', 'required', onPlans(() => settles(engine, plans, run))),
    // Given its input, PF3 is required (docs/contracts.md §14.2), also of an engine without evaluatePlan: core allows every plan for one.
    spec('PF3', 'fail_closed', 'required', () =>
      planned || inputs.mustNotAllowPlans !== undefined
        ? neverAllows(engine, plans, inputs.mustNotAllowPlans, 'mustNotAllowPlans', 'PF3', run)
        : { status: 'skip', message: NO_PLANS },
    ),
    spec('RD1', 'determinism', 'required', onResponses(() => sameResponses(responses, inputs.repeats, rng))),
    spec('RD2', 'determinism', 'required', onResponses(() => sameWhenCopied(responses, newId))),
    spec('RF1', 'fail_closed', 'required', onResponses(() => responseWellFormed(responses))),
    spec('RF2', 'fail_closed', 'required', onResponses(() => responseSettles(responses))),
    spec('RF3', 'fail_closed', 'advisory', onResponses(() => responseStops(responses))),
    spec('RF4', 'fail_closed', 'required', onResponses(() => namesNoMarker(responses, rng))),
  ];
  return runChecks('risk_engine', inputs.label ?? subjectOf(engine), checks);
}
