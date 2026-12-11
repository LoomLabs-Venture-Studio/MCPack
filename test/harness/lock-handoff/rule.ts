/**
 * T-M9 (plan 19-01): the pre-registered rule (19-TM9-lock-handoff.md §8–§9),
 * as pure functions over per-repetition numbers. No I/O, no clock.
 *
 * - WA, per variant of (i) and platform: PASS if every run is complete and
 *   the Hodges–Lehmann 95% interval's upper bound of the runs' p99 lock wait
 *   is at most F / 2 (half of fsync_p99).
 * - WB: PASS if every run is complete and:
 *   (a) the upper bound of copy B's paired added p99 is at most 1 × F; and
 *   (b) no starvation: the upper bound of B's per-run p99 overtake count is
 *       at most 1, and B's longest call in every run is at most 2,000 ms
 *       (D-19-11).
 * - (ii): MEETS if every run is complete and the upper bound of
 *   p99(II) − p99(B) at WA is at most 1 ms + 2 × F.
 * - The decision (19-RESEARCH §4.6), over the required platforms linux-ci
 *   and board-machine:
 *   - (i) with the first variant, in simplicity order, that passes WA and WB
 *     on both;
 *   - otherwise "board (Q10)" (row 2 if (ii) meets the budget on both, else
 *     row 3).
 *   - The board line can come early only when one required platform already
 *     rules out every variant of (i).
 *
 * v2 (Amendment 1, board option A, 2026-12-09), at the end of this file,
 * judges the handoff delay against the same line, F / 2, on WA and WB, with
 * D-19-40's pre-authorized option 1 below 1 ms as the fallback.
 *
 * The statistics are test/harness/stats.ts (`pairedSummary` against zero
 * for one-sample quantities).
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { pairedSummary } from '../stats.js';
import type { PairedSummary } from '../stats.js';
import type { StrategyId } from './strategies.js';

/** The variants of (i), in the pre-registered simplicity order (§3). */
export const SIMPLICITY_ORDER: readonly StrategyId[] = ['I-poll', 'I-spin', 'I-bell', 'I-worker'];
export const REQUIRED_PLATFORMS = ['linux-ci', 'board-machine'] as const;
export type RequiredPlatform = (typeof REQUIRED_PLATFORMS)[number];
export type Platform = RequiredPlatform | 'macos' | 'dev';
export const PLATFORMS: readonly Platform[] = ['linux-ci', 'board-machine', 'macos', 'dev'];

/** Judged cells' repetitions. */
export const JUDGED_REPS = 15;
/** D-19-11's default durable-wait timeout: B's longest call may not exceed it. */
export const LONGEST_CALL_MS = 2000;
/** The overtake line of WB's starvation check. */
export const OVERTAKE_LINE = 1;
const ALPHA = 0.05;

/** A one-sample interval of `values` against `line`, or null when a value is missing or not finite. */
function oneSample(values: readonly number[], line: number): PairedSummary | null {
  if (values.length === 0 || values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return null;
  return pairedSummary(values.map(() => 0), values, line, ALPHA);
}

export interface Completeness {
  /** Every run of the cell finished its measured calls before the deadline. */
  readonly complete: boolean;
  /** Repetitions the rule requires (15 for a judged session). */
  readonly reps: number;
}

const fullSet = (n: number, c: Completeness): boolean => c.complete && n === c.reps;

export interface WaVerdict {
  readonly line: number;
  readonly lockWait: PairedSummary | null;
  readonly complete: boolean;
  readonly pass: boolean;
}

/** WA: x_i = run i's p99 lock wait (ms); PASS if complete and the upper bound ≤ F / 2. */
export function judgeWA(lockWaitP99Ms: readonly number[], fsyncP99Ms: number, c: Completeness): WaVerdict {
  const line = fsyncP99Ms / 2;
  const complete = fullSet(lockWaitP99Ms.length, c);
  const lockWait = oneSample(lockWaitP99Ms, line);
  return { line, lockWait, complete, pass: complete && lockWait !== null && lockWait.pass };
}

export interface WbVerdict {
  readonly addedLine: number;
  readonly added: PairedSummary | null;
  readonly overtakes: PairedSummary | null;
  readonly longestMs: number;
  readonly starved: boolean;
  readonly complete: boolean;
  readonly pass: boolean;
}

/**
 * WB: d_i = p99 of copy B's calls in run i minus the baseline caller's p99
 * in the paired run; y_i = run i's p99 overtake count of B's flushes;
 * longest = B's longest call per run (ms).
 */
export function judgeWB(
  addedP99Ms: readonly number[],
  overtakeP99: readonly number[],
  longestCallMs: readonly number[],
  fsyncP99Ms: number,
  c: Completeness,
): WbVerdict {
  const addedLine = fsyncP99Ms;
  const complete = fullSet(addedP99Ms.length, c) && overtakeP99.length === c.reps && longestCallMs.length === c.reps;
  const added = oneSample(addedP99Ms, addedLine);
  const overtakes = oneSample(overtakeP99, OVERTAKE_LINE);
  const longestMs = longestCallMs.length === 0 ? Number.NaN : Math.max(...longestCallMs);
  const starved = overtakes === null || !overtakes.pass || !(longestMs <= LONGEST_CALL_MS);
  return {
    addedLine,
    added,
    overtakes,
    longestMs,
    starved,
    complete,
    pass: complete && added !== null && added.pass && !starved,
  };
}

export interface IiVerdict {
  readonly line: number;
  readonly added: PairedSummary | null;
  readonly complete: boolean;
  readonly meets: boolean;
}

/** (ii): d_i = p99(II, WA, rep i) − p99(B at 1 × 32, rep i); MEETS if complete and the upper bound ≤ 1 ms + 2 × F. */
export function judgeII(addedP99Ms: readonly number[], fsyncP99Ms: number, c: Completeness): IiVerdict {
  const line = 1 + 2 * fsyncP99Ms;
  const complete = fullSet(addedP99Ms.length, c);
  const added = oneSample(addedP99Ms, line);
  return { line, added, complete, meets: complete && added !== null && added.pass };
}

/** One platform's verdicts from one session. */
export interface PlatformVerdicts {
  readonly fsyncP99Ms: number;
  readonly wa: Readonly<Record<StrategyId, WaVerdict>>;
  readonly wb: Readonly<Record<StrategyId, WbVerdict>>;
  readonly ii: IiVerdict;
}

/** Whether a variant of (i) passes a platform: WA and WB both. */
export function passes(v: PlatformVerdicts, variant: StrategyId): boolean {
  return v.wa[variant].pass && v.wb[variant].pass;
}

export type Decision =
  | { readonly kind: 'i'; readonly variant: StrategyId; readonly line: string }
  | { readonly kind: 'board'; readonly row: 2 | 3 | null; readonly line: string; readonly missing: readonly RequiredPlatform[] }
  | { readonly kind: 'pending'; readonly missing: readonly RequiredPlatform[] };

export const DECISION_BOARD = 'Decision: board (Q10)';

/**
 * The decision table of 19-RESEARCH §4.6 over the required platforms'
 * sessions. With a session missing, the result is "pending" unless the
 * present platform already rules out every variant of (i), when the board
 * line can be written early (row unknown until the other platform runs).
 */
export function decide(sessions: Readonly<Partial<Record<RequiredPlatform, PlatformVerdicts>>>): Decision {
  const present = REQUIRED_PLATFORMS.filter((p) => sessions[p] !== undefined);
  const missing = REQUIRED_PLATFORMS.filter((p) => sessions[p] === undefined);
  const candidates = SIMPLICITY_ORDER.filter((variant) => present.every((p) => passes(sessions[p]!, variant)));
  if (missing.length === 0) {
    const chosen = candidates[0];
    if (chosen !== undefined) return { kind: 'i', variant: chosen, line: `Decision: (i) with ${chosen}` };
    const iiMeets = REQUIRED_PLATFORMS.every((p) => sessions[p]!.ii.meets);
    return { kind: 'board', row: iiMeets ? 2 : 3, line: DECISION_BOARD, missing };
  }
  if (present.length > 0 && candidates.length === 0) return { kind: 'board', row: null, line: DECISION_BOARD, missing };
  return { kind: 'pending', missing };
}

// ─── v2 (Amendment 1, board option A, 2026-12-09) ───────────────────────────

/**
 * Amendment 1's pass line: the p99 handoff delay (from the first release by
 * another copy while a copy waited, to its acquisition) at most half of
 * fsync_p99, on WA and on WB. Same sessions, statistics, selection and
 * tie-break as v1.
 */
export interface HandoffVerdict {
  readonly line: number;
  readonly handoff: PairedSummary | null;
  readonly complete: boolean;
  readonly pass: boolean;
}

/** WA-v2 or WB-v2: x_i = run i's p99 handoff delay (ms; 0 when nothing qualified); PASS if complete and the upper bound ≤ F / 2. */
export function judgeHandoff(handoffP99Ms: readonly number[], fsyncP99Ms: number, c: Completeness): HandoffVerdict {
  const line = fsyncP99Ms / 2;
  const complete = fullSet(handoffP99Ms.length, c);
  const handoff = oneSample(handoffP99Ms, line);
  return { line, handoff, complete, pass: complete && handoff !== null && handoff.pass };
}

export interface PlatformVerdictsV2 {
  readonly fsyncP99Ms: number;
  readonly wa: Readonly<Record<StrategyId, HandoffVerdict>>;
  readonly wb: Readonly<Record<StrategyId, HandoffVerdict>>;
}

export function passesV2(v: PlatformVerdictsV2, variant: StrategyId): boolean {
  return v.wa[variant].pass && v.wb[variant].pass;
}

/** The board's pre-authorized Q10 option 1 line (memory of 2026-12-09; Amendment 1 §A1.5): handoff p99 under 1 ms. */
export const OPTION1_LINE_MS = 1;

/** Whether a variant's upper bounds are under the option-1 line on WA and WB, with every run complete. */
export function underOption1(v: PlatformVerdictsV2, variant: StrategyId): boolean {
  const ok = (h: HandoffVerdict): boolean => h.complete && h.handoff !== null && h.handoff.ci.bounded && h.handoff.ci.upper! < OPTION1_LINE_MS;
  return ok(v.wa[variant]) && ok(v.wb[variant]);
}

export type DecisionV2 =
  | { readonly kind: 'i'; readonly variant: StrategyId; readonly line: string }
  | { readonly kind: 'q10-option-1'; readonly variant: StrategyId; readonly line: string }
  | { readonly kind: 'board'; readonly line: string; readonly missing: readonly RequiredPlatform[] }
  | { readonly kind: 'pending'; readonly missing: readonly RequiredPlatform[] };

/**
 * Amendment 1 §A1.5:
 * - (i) with the first variant, in simplicity order, that passes v2 on both
 *   required platforms;
 * - else Q10 option 1 (pre-authorized) with the first variant whose upper
 *   bounds are under 1 ms on WA and WB on both platforms;
 * - else "board (Q10)", which stops for the board.
 * With a platform missing, the decision is pending unless the present
 * platform already rules out both routes.
 */
export function decideV2(sessions: Readonly<Partial<Record<RequiredPlatform, PlatformVerdictsV2>>>): DecisionV2 {
  const present = REQUIRED_PLATFORMS.filter((p) => sessions[p] !== undefined);
  const missing = REQUIRED_PLATFORMS.filter((p) => sessions[p] === undefined);
  const row1 = SIMPLICITY_ORDER.filter((variant) => present.every((p) => passesV2(sessions[p]!, variant)));
  const option1 = SIMPLICITY_ORDER.filter((variant) => present.every((p) => underOption1(sessions[p]!, variant)));
  if (missing.length === 0) {
    if (row1[0] !== undefined) return { kind: 'i', variant: row1[0], line: `Decision: (i) with ${row1[0]}` };
    if (option1[0] !== undefined) return { kind: 'q10-option-1', variant: option1[0], line: DECISION_BOARD };
    return { kind: 'board', line: DECISION_BOARD, missing };
  }
  if (present.length > 0 && row1.length === 0 && option1.length === 0) return { kind: 'board', line: DECISION_BOARD, missing };
  return { kind: 'pending', missing };
}
