/**
 * Paired, distribution-free statistics for the latency harness (ADR-002
 * line 1 verdict; board, 2026-12-07). Pure functions, no I/O.
 *
 * - Walsh averages of paired differences d: (d_i + d_j) / 2 for i <= j.
 * - Hodges–Lehmann estimate: the median of the Walsh averages.
 * - Confidence interval: the distribution-free interval for the
 *   Hodges–Lehmann shift, [W_(T+1), W_(M−T)] of the M = n(n+1)/2 sorted
 *   Walsh averages, where T is the exact Wilcoxon signed-rank critical value
 *   (largest t with P(T+ <= t) <= alpha / 2 under the null), computed from
 *   the exact null distribution, not a table. For n = 15, alpha = 0.05:
 *   T = 25, so the interval is [W_(26), W_(95)] of 120.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

/**
 * Throws unless every value is a finite number (QA W8-M1). null, undefined,
 * NaN and ±Infinity are all rejected: in JavaScript `null - x` is a number
 * and NaN breaks the sort order, so either could turn a FAIL into a PASS.
 */
export function assertFiniteSample(values: readonly unknown[], what: string): void {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`stats: ${what}[${i}] is ${String(v)}, not a finite number`);
    }
  }
}

/** Every (d_i + d_j) / 2 for i <= j, sorted ascending; throws on any non-finite input or average. */
export function walshAverages(d: readonly number[]): number[] {
  assertFiniteSample(d, 'd');
  const out: number[] = [];
  for (let i = 0; i < d.length; i++) {
    for (let j = i; j < d.length; j++) out.push((d[i]! + d[j]!) / 2);
  }
  assertFiniteSample(out, 'Walsh averages');
  return out.sort((a, b) => a - b);
}

/** The median of a sorted, non-empty array: the mean of the middle two when the count is even. */
function sortedMedian(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The Hodges–Lehmann estimate: the median of the Walsh averages. */
export function hodgesLehmann(d: readonly number[]): number {
  if (d.length === 0) throw new Error('stats: hodgesLehmann of no data');
  return sortedMedian(walshAverages(d));
}

/**
 * The exact null distribution of the Wilcoxon signed-rank statistic T+ for
 * n untied pairs: entry t is the number of the 2^n sign patterns whose
 * positive ranks sum to t (t = 0 .. n(n+1)/2). Exact in doubles for n <= 53.
 */
export function signedRankNullCounts(n: number): number[] {
  if (!Number.isInteger(n) || n < 1 || n > 53) throw new Error(`stats: n must be an integer in 1..53, got ${n}`);
  const max = (n * (n + 1)) / 2;
  const counts = new Array<number>(max + 1).fill(0);
  counts[0] = 1;
  for (let rank = 1; rank <= n; rank++) {
    for (let t = max; t >= rank; t--) counts[t]! += counts[t - rank]!;
  }
  return counts;
}

/**
 * The exact two-sided critical value of the Wilcoxon signed-rank test: the
 * largest t with P(T+ <= t) <= alphaTwoSided / 2, or -1 when even t = 0 is
 * too likely (no test at that n and alpha; for example n = 5 at 0.05).
 */
export function wilcoxonCriticalValue(n: number, alphaTwoSided: number): number {
  if (!(alphaTwoSided > 0 && alphaTwoSided < 1)) throw new Error(`stats: alpha must be in (0, 1), got ${alphaTwoSided}`);
  const counts = signedRankNullCounts(n);
  const limit = (alphaTwoSided / 2) * 2 ** n;
  let cumulative = 0;
  let critical = -1;
  for (let t = 0; t < counts.length; t++) {
    cumulative += counts[t]!;
    if (cumulative > limit) break;
    critical = t;
  }
  return critical;
}

/** A Hodges–Lehmann confidence interval; bounds are null when it is unbounded. */
export interface ShiftInterval {
  readonly level: number;
  readonly criticalT: number;
  readonly walshCount: number;
  /** 1-based order-statistic indices into the sorted Walsh averages, or null when unbounded. */
  readonly lowerIndex: number | null;
  readonly upperIndex: number | null;
  readonly lower: number | null;
  readonly upper: number | null;
  readonly bounded: boolean;
}

/** The distribution-free (1 − alpha) interval [W_(T+1), W_(M−T)] for the Hodges–Lehmann shift. */
export function wilcoxonCI(d: readonly number[], alphaTwoSided: number): ShiftInterval {
  const walsh = walshAverages(d);
  const criticalT = wilcoxonCriticalValue(d.length, alphaTwoSided);
  const level = 1 - alphaTwoSided;
  if (criticalT < 0) {
    return { level, criticalT, walshCount: walsh.length, lowerIndex: null, upperIndex: null, lower: null, upper: null, bounded: false };
  }
  const lowerIndex = criticalT + 1;
  const upperIndex = walsh.length - criticalT;
  return {
    level,
    criticalT,
    walshCount: walsh.length,
    lowerIndex,
    upperIndex,
    lower: walsh[lowerIndex - 1]!,
    upper: walsh[upperIndex - 1]!,
    bounded: true,
  };
}

/**
 * The paired comparison of one cell pair: d_i = treatment_i − baseline_i, by
 * repetition. Throws on any non-finite sample or difference, or a NaN limit
 * (+Infinity is allowed: it means "no limit").
 */
export interface PairedSummary {
  readonly n: number;
  readonly differences: readonly number[];
  readonly hodgesLehmann: number;
  readonly ci: ShiftInterval;
  readonly limit: number;
  /** PASS only if the interval is bounded and its upper bound is within the limit. */
  readonly pass: boolean;
}

export function pairedSummary(
  baseline: readonly number[],
  treatment: readonly number[],
  limit: number,
  alphaTwoSided = 0.05,
): PairedSummary {
  if (baseline.length === 0 || baseline.length !== treatment.length) {
    throw new Error(`stats: paired samples must be non-empty and equal in length (${baseline.length} vs ${treatment.length})`);
  }
  assertFiniteSample(baseline, 'baseline');
  assertFiniteSample(treatment, 'treatment');
  if (typeof limit !== 'number' || Number.isNaN(limit)) throw new Error(`stats: limit is ${String(limit)}, not a number`);
  const differences = treatment.map((t, i) => t - baseline[i]!);
  assertFiniteSample(differences, 'differences');
  const ci = wilcoxonCI(differences, alphaTwoSided);
  return {
    n: differences.length,
    differences,
    hodgesLehmann: hodgesLehmann(differences),
    ci,
    limit,
    pass: ci.bounded && ci.upper! <= limit,
  };
}
