/**
 * Phase 21A: the old-against-new latency comparison's parser and its
 * pre-registered verdict (test/harness/latency-compare-core.ts). The samples
 * are progress lines of real `--quick --reps 2` sessions, their event-loop
 * notes cut.
 */

import { describe, expect, it } from 'vitest';
import { compareRounds, parseSession, verdictOf } from './harness/latency-compare-core.js';
import type { Round, Sample } from './harness/latency-compare-core.js';

const GATED_STDERR = [
  '[1/12] rep 0 N=1 W1/L1/B1: p50 0.112 p99 0.881 ms, 7968/s [2026-07-28] (process 457 ms)',
  '[2/12] rep 0 N=1 W1/L1/G0: p50 0.163 p99 0.856 ms, 5504/s [2026-07-28] (process 510 ms)',
  '[3/12] rep 0 N=1 Wg/L1/Gp: p50 0.271 p99 1.073 ms, 3413/s [2026-07-28] (process 649 ms)',
  '[4/12] rep 0 N=32 W1/L1/B1: p50 2.804 p99 5.997 ms, 10521/s [2026-07-28] (process 379 ms)',
  '[5/12] rep 0 N=32 W1/L1/G0: p50 3.662 p99 4.784 ms, 8919/s [2026-07-28] (process 413 ms)',
  '[6/12] rep 0 N=32 Wg/L1/Gp: p50 9.841 p99 13.203 ms, 3191/s [2026-07-28] (process 669 ms)',
  '[7/12] rep 1 N=1 Wg/L1/Gp: p50 0.246 p99 0.924 ms, 3681/s [2026-07-28] (process 613 ms)',
  '[8/12] rep 1 N=1 W1/L1/G0: p50 0.156 p99 0.848 ms, 5861/s [2026-07-28] (process 479 ms)',
  '[9/12] rep 1 N=1 W1/L1/B1: p50 0.105 p99 0.759 ms, 8139/s [2026-07-28] (process 414 ms)',
  '[10/12] rep 1 N=32 Wg/L1/Gp: p50 8.87 p99 13.884 ms, 3354/s [2026-07-28] (process 637 ms)',
  '[11/12] rep 1 N=32 W1/L1/G0: p50 3.393 p99 4.304 ms, 9367/s [2026-07-28] (process 392 ms)',
  '[12/12] rep 1 N=32 W1/L1/B1: p50 2.69 p99 6.491 ms, 10797/s [2026-07-28] (process 370 ms)',
].join('\n');

const DURABLE_STDERR = [
  '[1/16] rep 0 N=1 W1/L1/B1′: p50 0.11 p99 0.801 ms, 7994/s (process 457 ms)',
  '[2/16] rep 0 N=1 W1/L1/G0′d: p50 5.894 p99 10.835 ms, 168/s (process 8002 ms), 1.001 flushes a call, flush p99 7.167 ms',
  '[3/16] rep 0 N=1 Wg/L1/Gp′d: p50 6.086 p99 12.097 ms, 161/s (process 8313 ms), 1.002 flushes a call, flush p99 6.83 ms',
  '[4/16] rep 0 N=32 W1/L1/B1′: p50 2.829 p99 4.772 ms, 11015/s (process 396 ms)',
  '[5/16] rep 0 N=32 W1/L1/G0′d: p50 11.047 p99 15.174 ms, 2821/s (process 1090 ms), 0.033 flushes a call, flush p99 12.048 ms',
  '[6/16] rep 0 N=32 Wg/L1/Gp′d: p50 14.941 p99 20.883 ms, 2088/s (process 1274 ms), 0.033 flushes a call, flush p99 10.073 ms',
  '[7/16] rep 1 N=1 Wg/L1/Gp′d: p50 4.136 p99 7.068 ms, 227/s (process 6049 ms), 1.002 flushes a call, flush p99 6.487 ms',
  '[8/16] rep 1 N=1 W1/L1/G0′d: p50 3.956 p99 7.071 ms, 257/s (process 5487 ms), 1.001 flushes a call, flush p99 6.608 ms',
  '[9/16] rep 1 N=1 W1/L1/B1′: p50 0.118 p99 0.837 ms, 7486/s (process 465 ms)',
  '[10/16] rep 1 N=32 Wg/L1/Gp′d: p50 14.645 p99 20.95 ms, 2118/s (process 1285 ms), 0.033 flushes a call, flush p99 12.108 ms',
  '[11/16] rep 1 N=32 W1/L1/G0′d: p50 10.079 p99 14.088 ms, 2996/s (process 1103 ms), 0.033 flushes a call, flush p99 9.079 ms',
  '[12/16] rep 1 N=32 W1/L1/B1′: p50 2.835 p99 5.179 ms, 10859/s (process 393 ms)',
  '[13/16] miss catch-up probe G0′d N=1 (reported): 0.001 get-stats a call, stat p50 13 µs, p99 115.334 µs; 2 stats a flush',
].join('\n');

/** A session's final report as the harness prints it, between `{` and `}` lines, followed by its text lines. */
function stdout(mode: 'gated' | 'durable', exitCode?: number, cell?: Record<string, unknown>): string {
  const report = { mode, ...(exitCode === undefined ? {} : { exitCode }), ...(cell === undefined ? {} : { ungated_W1_G0_minus_B1: { 'N=1': cell } }) };
  return `${JSON.stringify(report, null, 2)}\nclient transport: harness\n`;
}

const unboundedFail = { verdict: 'FAIL', ci95: 'unbounded at this n', hodgesLehmannMs: 0.1, limitMs: 50 };

describe('parseSession', () => {
  it('reads every run of a gated session', () => {
    const { samples, ceiling } = parseSession('gated', 2, stdout('gated', 0), GATED_STDERR, 0);
    expect(samples).toHaveLength(12);
    expect(samples[0]).toEqual({ rep: 0, conc: 1, variant: 'B1', p50: 0.112, p99: 0.881 });
    expect(samples.at(-1)).toEqual({ rep: 1, conc: 32, variant: 'B1', p50: 2.69, p99: 6.491 });
    expect(ceiling).toEqual({ exceeded: [], unbounded: [] });
  });

  it('reads the durable variants and skips the catch-up probe lines', () => {
    const { samples } = parseSession('durable', 2, stdout('durable'), DURABLE_STDERR, 0);
    expect(samples).toHaveLength(12);
    expect(samples[1]).toEqual({ rep: 0, conc: 1, variant: 'G0′d', p50: 5.894, p99: 10.835 });
  });

  it('counts an exit 1 for a FAIL cell, telling an unbounded CI from a passed ceiling', () => {
    const unbounded = parseSession('gated', 2, stdout('gated', 1, unboundedFail), GATED_STDERR, 1);
    expect(unbounded.ceiling).toEqual({ exceeded: [], unbounded: ['ungated_W1_G0_minus_B1 N=1'] });
    const past = parseSession('gated', 2, stdout('gated', 1, { ...unboundedFail, hodgesLehmannMs: 51 }), GATED_STDERR, 1);
    expect(past.ceiling.exceeded).toEqual(['ungated_W1_G0_minus_B1 N=1']);
  });

  it('aborts on any other failure or a wrong run count', () => {
    expect(() => parseSession('gated', 2, stdout('gated', 1), GATED_STDERR, 1)).toThrow('no FAIL cell');
    expect(() => parseSession('gated', 2, '', GATED_STDERR, 1)).toThrow('no final report');
    expect(() => parseSession('gated', 2, stdout('gated', 0), GATED_STDERR, 2)).toThrow('exited with 2');
    expect(() => parseSession('gated', 2, stdout('gated', 0), GATED_STDERR, null)).toThrow('exited with null');
    const short = GATED_STDERR.split('\n').slice(1).join('\n');
    expect(() => parseSession('gated', 2, stdout('gated', 0), short, 0)).toThrow('11 runs, expected 12');
    const twice = `${GATED_STDERR}\n${GATED_STDERR.split('\n')[0]}`;
    expect(() => parseSession('gated', 2, stdout('gated', 0), twice, 0)).toThrow('two runs of');
  });
});

/** `rounds` rounds of 2 repetitions; `ms(side, variant, i)` gives the value of pair i for both percentiles. */
function synthetic(ms: (side: 'base' | 'head', variant: string, i: number) => number, rounds = 8): Round[] {
  const side = (name: 'base' | 'head', round: number): Sample[] =>
    ['B1', 'G0', 'Gp'].flatMap((variant) =>
      [1, 32].flatMap((conc) =>
        [0, 1].map((rep) => {
          const value = ms(name, variant, round * 2 + rep);
          return { rep, conc, variant, p50: value, p99: value };
        }),
      ),
    );
  return Array.from({ length: rounds }, (_, round) => ({ base: side('base', round), head: side('head', round) }));
}

const flat = (variant: string): number => (variant === 'B1' ? 1 : 2);
const verdicts = (rounds: Round[]): string[] => compareRounds('gated', 2, rounds).cells.map((c) => c.verdict);

describe('the pre-registered verdict', () => {
  it('calls an obvious slowdown SLOWER, in all 8 cells', () => {
    const rounds = synthetic((side, variant, i) => flat(variant) + (side === 'head' && variant !== 'B1' ? 1 + i * 0.001 : 0));
    expect(verdicts(rounds)).toEqual(Array(8).fill('SLOWER'));
  });

  it('calls identical trees NO CLEAR SLOWDOWN', () => {
    expect(verdicts(synthetic((_side, variant, i) => flat(variant) + i * 0.01))).toEqual(Array(8).fill('NO CLEAR SLOWDOWN'));
  });

  it('calls noise around zero INCONCLUSIVE', () => {
    const rounds = synthetic((side, variant, i) => flat(variant) + (side === 'head' && variant !== 'B1' ? (i % 2 === 0 ? 3 : -3) + i * 0.01 : 0));
    expect(verdicts(rounds)).toEqual(Array(8).fill('INCONCLUSIVE'));
  });

  it('subtracts the bare difference between the trees', () => {
    const { cells, bare } = compareRounds('gated', 2, synthetic((side, variant) => flat(variant) + (side === 'head' ? 1 : 0)));
    expect(cells.every((c) => c.estimate === 0)).toBe(true);
    expect(bare.every((b) => b.estimate === 1)).toBe(true);
  });

  it('takes the margin from the floor or from a quarter of the base overhead', () => {
    const margin = (gate: number): number =>
      compareRounds('gated', 2, synthetic((_side, variant) => (variant === 'B1' ? 1 : gate))).cells[0]!.marginMs;
    expect(margin(1.1)).toBe(0.25);
    expect(margin(9)).toBe(2);
  });

  it('notes a small slowdown within the margin, and never passes an unbounded CI', () => {
    expect(verdictOf({ n: 16, estimate: 0.1, lower: 0.05, upper: 0.2 }, 0.25)).toEqual({
      verdict: 'NO CLEAR SLOWDOWN',
      note: 'small slowdown within the margin',
    });
    expect(verdictOf({ n: 16, estimate: 0.2, lower: 0.1, upper: 0.4 }, 0.25).verdict).toBe('INCONCLUSIVE');
    expect(verdictOf({ n: 16, estimate: 0.25, lower: 0.1, upper: 0.4 }, 0.25).verdict).toBe('SLOWER');
    expect(verdicts(synthetic((_side, variant) => flat(variant), 1))).toEqual(Array(8).fill('INCONCLUSIVE'));
  });

  it('throws on a missing cell', () => {
    const rounds = synthetic((_side, variant) => flat(variant));
    const broken = [{ base: rounds[0]!.base, head: rounds[0]!.head.filter((s) => !(s.variant === 'Gp' && s.conc === 32)) }];
    expect(() => compareRounds('gated', 2, broken)).toThrow('0 runs of Gp N=32 rep 0');
  });
});
