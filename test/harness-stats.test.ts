import { describe, expect, it } from 'vitest';
import {
  assertFiniteSample,
  hodgesLehmann,
  pairedSummary,
  signedRankNullCounts,
  walshAverages,
  wilcoxonCI,
  wilcoxonCriticalValue,
} from './harness/stats.js';

describe('walshAverages', () => {
  it('returns every (d_i + d_j) / 2 for i <= j, sorted ascending', () => {
    expect(walshAverages([3, 1, 2])).toEqual([1, 1.5, 2, 2, 2.5, 3]);
  });

  it('has n(n+1)/2 entries', () => {
    expect(walshAverages(Array.from({ length: 15 }, (_, i) => i))).toHaveLength(120);
  });

  it('is empty for no data', () => {
    expect(walshAverages([])).toEqual([]);
  });
});

describe('hodgesLehmann', () => {
  it('is the median of the Walsh averages, the mean of the middle two when their count is even', () => {
    // Walsh averages of [1, 2, 9]: 1, 1.5, 2, 5, 5.5, 9 -> even count, (2 + 5) / 2
    expect(hodgesLehmann([1, 2, 9])).toBe(3.5);
  });

  it('is the middle Walsh average when their count is odd', () => {
    // n = 1: one Walsh average; n = 2: three
    expect(hodgesLehmann([4])).toBe(4);
    expect(hodgesLehmann([0, 10])).toBe(5);
  });

  it('is robust to one outlier, unlike the mean', () => {
    expect(hodgesLehmann([0.1, 0.2, 0.3, 0.4, 100])).toBeCloseTo(0.3, 10);
  });

  it('is the common value for an all-equal input', () => {
    expect(hodgesLehmann(Array.from({ length: 15 }, () => 0.42))).toBe(0.42);
  });

  it('rejects empty input', () => {
    expect(() => hodgesLehmann([])).toThrow(/no data/);
  });
});

describe('signedRankNullCounts', () => {
  it('counts the 2^n sign patterns by rank sum (n = 3)', () => {
    // subsets of {1,2,3} by sum: 0:1, 1:1, 2:1, 3:2, 4:1, 5:1, 6:1
    expect(signedRankNullCounts(3)).toEqual([1, 1, 1, 2, 1, 1, 1]);
  });

  it('sums to 2^n and is symmetric (n = 15)', () => {
    const counts = signedRankNullCounts(15);
    expect(counts).toHaveLength(121);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2 ** 15);
    expect(counts).toEqual([...counts].reverse());
  });
});

describe('wilcoxonCriticalValue (exact, against published tables)', () => {
  // Two-sided alpha = 0.05: n = 5 has none, n = 6 -> 0, n = 10 -> 8, n = 15 -> 25.
  it('has no two-sided 0.05 critical value at n = 5 (smallest p = 1/32 > 0.025)', () => {
    expect(wilcoxonCriticalValue(5, 0.05)).toBe(-1);
  });

  it('is 0 at n = 6, two-sided 0.05', () => {
    expect(wilcoxonCriticalValue(6, 0.05)).toBe(0);
  });

  it('is 8 at n = 10, two-sided 0.05', () => {
    expect(wilcoxonCriticalValue(10, 0.05)).toBe(8);
  });

  it('is 25 at n = 15, two-sided 0.05', () => {
    expect(wilcoxonCriticalValue(15, 0.05)).toBe(25);
  });

  // Two-sided alpha = 0.10 (one-sided 0.05): n = 5 -> 0, n = 10 -> 10, n = 15 -> 30.
  it('matches the two-sided 0.10 column: n = 5 -> 0, n = 10 -> 10, n = 15 -> 30', () => {
    expect(wilcoxonCriticalValue(5, 0.1)).toBe(0);
    expect(wilcoxonCriticalValue(10, 0.1)).toBe(10);
    expect(wilcoxonCriticalValue(15, 0.1)).toBe(30);
  });

  it('is the largest T whose lower tail is within alpha / 2 (n = 15)', () => {
    const counts = signedRankNullCounts(15);
    const tail = (t: number): number => counts.slice(0, t + 1).reduce((a, b) => a + b, 0) / 2 ** 15;
    expect(tail(25)).toBeLessThanOrEqual(0.025);
    expect(tail(26)).toBeGreaterThan(0.025);
  });

  it('rejects a bad n or alpha', () => {
    expect(() => wilcoxonCriticalValue(0, 0.05)).toThrow();
    expect(() => wilcoxonCriticalValue(15, 0)).toThrow();
    expect(() => wilcoxonCriticalValue(15, 1)).toThrow();
  });
});

describe('wilcoxonCI', () => {
  it('is [W_(26), W_(95)] of the 120 sorted Walsh averages at n = 15', () => {
    const d = Array.from({ length: 15 }, (_, i) => (i * 7) % 15); // a permutation of 0..14
    const w = walshAverages(d);
    const ci = wilcoxonCI(d, 0.05);
    expect(ci.criticalT).toBe(25);
    expect(ci.walshCount).toBe(120);
    expect(ci.lowerIndex).toBe(26);
    expect(ci.upperIndex).toBe(95);
    expect(ci.lower).toBe(w[25]);
    expect(ci.upper).toBe(w[94]);
    expect(ci.bounded).toBe(true);
  });

  it('is unbounded when no critical value exists (n = 5, or a quick run with n = 1)', () => {
    for (const n of [1, 5]) {
      const ci = wilcoxonCI(Array.from({ length: n }, (_, i) => i), 0.05);
      expect(ci.bounded).toBe(false);
      expect(ci.lower).toBeNull();
      expect(ci.upper).toBeNull();
    }
  });

  it('collapses to the common value for an all-equal input', () => {
    const ci = wilcoxonCI(Array.from({ length: 15 }, () => -0.25), 0.05);
    expect(ci.lower).toBe(-0.25);
    expect(ci.upper).toBe(-0.25);
  });
});

describe('pairedSummary', () => {
  it('pairs by repetition, computes d_i = treatment - baseline, HL, CI and the verdict', () => {
    const baseline = Array.from({ length: 15 }, () => 1);
    const treatment = Array.from({ length: 15 }, (_, i) => 1 + 0.1 * (i % 5)); // d in {0,...,0.4}
    const s = pairedSummary(baseline, treatment, 1);
    expect(s.n).toBe(15);
    expect(s.differences).toHaveLength(15);
    expect(s.hodgesLehmann).toBeCloseTo(0.2, 10);
    expect(s.ci.bounded).toBe(true);
    expect(s.ci.upper!).toBeLessThanOrEqual(0.4);
    expect(s.pass).toBe(true);
    expect(pairedSummary(baseline, treatment, 0.1).pass).toBe(false);
  });

  it('fails when the CI is unbounded, whatever the estimate', () => {
    expect(pairedSummary([1], [1], 1).pass).toBe(false);
  });

  it('rejects unequal or empty samples', () => {
    expect(() => pairedSummary([1, 2], [1], 1)).toThrow();
    expect(() => pairedSummary([], [], 1)).toThrow();
  });
});

describe('non-finite inputs (QA W8-M1): a NaN, Infinity or null can never turn FAIL into PASS', () => {
  const base15 = (): number[] => Array.from({ length: 15 }, () => 5);
  const bad: ReadonlyArray<[string, unknown]> = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
    ['undefined', undefined],
    ['a string', '5'],
  ];

  it.each(bad)('assertFiniteSample rejects %s', (_name, value) => {
    expect(() => assertFiniteSample([1, value, 2], 'x')).toThrow(/x\[1\].*not a finite number/);
  });

  it('assertFiniteSample accepts finite numbers, including 0 and negatives', () => {
    expect(() => assertFiniteSample([0, -1.5, 3], 'x')).not.toThrow();
  });

  it.each(bad)('pairedSummary throws on one %s in the treatment among real values', (_name, value) => {
    const treatment: unknown[] = base15().map((x) => x + 0.5);
    treatment[7] = value;
    expect(() => pairedSummary(base15(), treatment as number[], 1)).toThrow(/treatment\[7\]/);
  });

  it.each(bad)('pairedSummary throws on one %s in the baseline', (_name, value) => {
    const baseline: unknown[] = base15();
    baseline[0] = value;
    expect(() => pairedSummary(baseline as number[], base15(), 1)).toThrow(/baseline\[0\]/);
  });

  it('pairedSummary throws on an all-null or all-NaN treatment, which used to PASS', () => {
    const nulls = Array.from({ length: 15 }, () => null) as unknown as number[];
    const nans = Array.from({ length: 15 }, () => Number.NaN);
    expect(() => pairedSummary(base15(), nulls, 1)).toThrow(/not a finite number/);
    expect(() => pairedSummary(base15(), nans, 1)).toThrow(/not a finite number/);
  });

  it('pairedSummary throws when a difference overflows to Infinity', () => {
    expect(() => pairedSummary([-Number.MAX_VALUE], [Number.MAX_VALUE], 1)).toThrow(/differences\[0\]/);
  });

  it('pairedSummary rejects a NaN limit but allows +Infinity (no limit)', () => {
    expect(() => pairedSummary(base15(), base15(), Number.NaN)).toThrow(/limit/);
    expect(pairedSummary(base15(), base15(), Number.POSITIVE_INFINITY).pass).toBe(true);
  });

  it('walshAverages, hodgesLehmann and wilcoxonCI throw on a non-finite difference', () => {
    const d = [0.1, Number.NaN, 0.3];
    expect(() => walshAverages(d)).toThrow(/d\[1\]/);
    expect(() => hodgesLehmann(d)).toThrow(/not a finite number/);
    expect(() => wilcoxonCI([...d, ...base15()], 0.05)).toThrow(/not a finite number/);
  });

  it('walshAverages throws when an average overflows', () => {
    // (MAX + MAX) / 2 overflows to Infinity before the division.
    expect(() => walshAverages([Number.MAX_VALUE, Number.MAX_VALUE])).toThrow(/Walsh averages/);
  });
});
