/**
 * Running the response hook (docs/contracts.md §3.5; 21C contracts §1.3): `evaluateResponse` on the copy of a tool's
 * answer, with its time limit and its output check. The hook can only raise a score or fire a rule ID. It never stops
 * an answer: whatever it does, {@link runResponseHook} resolves, and the caller returns the answer as the tool sent it.
 *
 * `answer-check.ts` calls it for a direct call's answer, once sessions are switched on.
 *
 * @since v2.0 (Phase 21)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { CallContext, ResponseContext, RiskEngine } from '../contracts.js';
import { RESPONSE_TIMEOUT_MS } from '../contracts.js';
import { projectAnswer } from './projection.js';
import { readResponseOutput } from './risk-engine.js';

/**
 * Why an answer wasn't checked (the session's mark, an `UnscreenedReason`), and the rule ID its `completed` record
 * gets for it.
 *
 * @since v2.0 (Phase 21)
 */
export const RESPONSE_RULES = Object.freeze({
  response_timeout: 'response.timeout',
  response_error: 'response.error',
  response_skipped: 'response.skipped',
} as const);

/** @since v2.0 (Phase 21) */
export type ResponseFailure = keyof typeof RESPONSE_RULES;

/**
 * What came of one answer's check.
 *
 * @since v2.0 (Phase 21)
 */
export interface ResponseCheck {
  /** Absent when the hook answered in time with well-formed output. */
  readonly unscreened?: ResponseFailure;
  /** Every score the hook gave, in name order, without a prototype; none when the answer wasn't checked. */
  readonly scores: Readonly<Record<string, number>>;
  /** For the `completed` record, after the settlement's own rule IDs: the hook's in its order, or the one of {@link RESPONSE_RULES}. */
  readonly rules: readonly string[];
}

/** An engine with the hook. */
export type RespondingEngine = RiskEngine & Required<Pick<RiskEngine, 'evaluateResponse'>>;

export function hasResponseHook(engine: RiskEngine | undefined): engine is RespondingEngine {
  return engine?.evaluateResponse !== undefined;
}

const NO_SCORES: Readonly<Record<string, number>> = Object.freeze(Object.create(null) as Record<string, number>);

/**
 * The outcome for an answer the hook didn't check. For `response_skipped` (watch mode forwarded a call that enforce
 * would have stopped before the engine) the caller uses it without running anything.
 *
 * @since v2.0 (Phase 21)
 */
export function uncheckedAnswer(reason: ResponseFailure): ResponseCheck {
  return Object.freeze({ unscreened: reason, scores: NO_SCORES, rules: Object.freeze([RESPONSE_RULES[reason]]) });
}

/** The hook's output as a check; `response_error` when it is malformed. */
function checkOf(raw: unknown): ResponseCheck {
  const reading = readResponseOutput(raw);
  if (!reading.ok) return uncheckedAnswer('response_error');
  const scores = Object.create(null) as Record<string, number>;
  for (const [name, value] of reading.output.scores) scores[name] = value;
  return Object.freeze({ scores: Object.freeze(scores), rules: Object.freeze(reading.output.rules.map((rule) => rule.id)) });
}

/** What {@link inTime} gives when the time was over first. */
export const TIME_UP = Symbol('time up');

/**
 * `work`, or {@link TIME_UP} after `RESPONSE_TIMEOUT_MS`, or sooner when something calls the function that `running` holds
 * meanwhile. `work` is listened to to its end, so a failure after the limit is handled, and ignored.
 *
 * @since v2.0 (Phase 21)
 */
export async function inTime<T>(work: Promise<T>, running?: Set<() => void>): Promise<T | typeof TIME_UP> {
  let stop!: () => void;
  const timeUp = new Promise<typeof TIME_UP>((resolve) => (stop = () => resolve(TIME_UP)));
  const timer = setTimeout(stop, RESPONSE_TIMEOUT_MS);
  running?.add(stop);
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
    running?.delete(stop);
  }
}

/**
 * Run the hook once on an answer. Never rejects.
 *
 * - `copy`: what `copyAnswer` returned; undefined, for an answer that can't be copied, is `response_error` and the
 *   hook isn't run.
 * - `ctx`: the context the engine got for this call, with `session` read again. The hook gets a frozen copy of it with
 *   the projection.
 * - The time limit runs on the steady clock until the output has been read and checked. So a hook that held the thread
 *   past it, in its code or in a getter of its output, is a timeout although its answer is there before the timer can
 *   fire. At the limit `signal` aborts, and what the hook does later is ignored.
 * - The clock starts after the projection, right before the hook is called. So neither this answer's copy nor one made
 *   before it counts. A copy of another answer made while the hook works does: it holds the thread.
 * - `running`: holds, while the hook works, the function that ends the check at once, as if the time were over.
 *
 * @since v2.0 (Phase 21)
 */
export async function runResponseHook(engine: RespondingEngine, ctx: CallContext, copy: CallToolResult | undefined, running?: Set<() => void>): Promise<ResponseCheck> {
  if (copy === undefined) return uncheckedAnswer('response_error');
  const controller = new AbortController();
  let started = performance.now();
  let check: ResponseCheck | undefined;
  try {
    const given: ResponseContext = Object.freeze({ ...ctx, response: projectAnswer(copy) });
    started = performance.now();
    const raw = await inTime(Promise.resolve().then(() => engine.evaluateResponse(given, controller.signal)), running);
    if (raw !== TIME_UP) check = checkOf(raw);
  } catch {
    check = uncheckedAnswer('response_error');
  }
  if (check !== undefined && performance.now() - started < RESPONSE_TIMEOUT_MS) return check;
  controller.abort();
  return uncheckedAnswer('response_timeout');
}
