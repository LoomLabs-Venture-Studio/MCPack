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
