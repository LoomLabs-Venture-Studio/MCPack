/**
 * Phase 21A: did this tree make MCPack slower than a base tree? The pure part
 * of `latency-compare.ts`: parsing a harness session's output, the paired
 * statistic and the verdict. No I/O.
 *
 * Question and design. Both trees run on one machine, alternating, each with
 * its own harness (`latency-v2.ts`) and its own lockfile, so the SDK's own
 * change between the trees is part of the difference; the bare (B1′)
 * difference is reported to show it. This is a relative comparison only. It
 * is not the judged absolute run and says nothing about the product limits.
 *
 * Statistic, per cell (gate variant × N) and percentile (p50, p99):
 * - overhead = gate − bare, within one tree, round and repetition;
 * - d = overhead(head) − overhead(base), paired by round and repetition;
 * - the Hodges–Lehmann estimate of d and its exact Wilcoxon 95% CI
 *   (stats.ts).
 * The repetitions of one round share a session, so the pairs are not fully
 * independent; the A/A control (base against a second copy of base) shows how
 * often the method raises a false alarm on the runner.
 *
 * PRE-REGISTERED VERDICT, fixed before any result was seen. Not to be tuned.
 * margin = the greater of 0.25 ms and 25% of the base's median overhead for
 * that cell and percentile.
 * - SLOWER: the CI's lower bound > 0 and the estimate >= margin.
 * - NO CLEAR SLOWDOWN: otherwise, the CI's upper bound <= margin. If the
 *   lower bound is also > 0, noted as a small slowdown within the margin.
 * - INCONCLUSIVE: anything else, an unbounded CI included. It is not a pass.
 */

import { assertFiniteSample, hodgesLehmann, wilcoxonCI } from './stats.js';

export const MARGIN_FLOOR_MS = 0.25;
export const MARGIN_FRACTION = 0.25;
export const ALPHA = 0.05;
export const CONCURRENCIES: readonly number[] = [1, 32];
export const PERCENTILES = ['p50', 'p99'] as const;

export type Mode = 'gated' | 'durable';
export type Percentile = (typeof PERCENTILES)[number];
export type Verdict = 'SLOWER' | 'NO CLEAR SLOWDOWN' | 'INCONCLUSIVE';

/** The variants of each mode, under the names the harness prints; the first is the bare one. */
export const VARIANTS: Readonly<Record<Mode, readonly string[]>> = {
  gated: ['B1', 'G0', 'Gp'],
  durable: ['B1′', 'G0′d', 'Gp′d'],
};

/** One run of a session: one variant at one N in one repetition. */
export interface Sample {
  readonly rep: number;
  readonly conc: number;
  readonly variant: string;
  readonly p50: number;
  readonly p99: number;
}

/** A CI-ceiling result of a session, reported and never part of the verdict here. */
export interface SessionCeiling {
  /** Cells whose estimate is past the CI ceiling, or whose bounded CI failed it. */
  readonly exceeded: readonly string[];
  /** Cells the harness printed as FAIL only because its own CI is unbounded at this few repetitions. */
  readonly unbounded: readonly string[];
}

export interface Session {
  readonly samples: readonly Sample[];
  readonly ceiling: SessionCeiling;
}

const RUN_LINE = /^\[\d+\/\d+\] rep (\d+) N=(\d+) (?:W1|Wg)\/L1\/(\S+): p50 (\S+) p99 (\S+) ms, /;

/** The harness's final report: the JSON object it prints on stdout, from a `{` line to a `}` line. */
function finalReport(stdout: string): Record<string, unknown> {
  const lines = stdout.split('\n');
  const start = lines.indexOf('{');
  const end = lines.indexOf('}', start + 1);
  if (start < 0 || end < 0) throw new Error('latency-compare: the session printed no final report');
  return JSON.parse(lines.slice(start, end + 1).join('\n')) as Record<string, unknown>;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Parses one harness session (gated or durable mode). Throws unless there is
 * exactly one sample per variant × N × repetition, and unless an exit status
 * of 1 comes with a final report that names a FAIL cell: any other failure
 * aborts the comparison.
 */
export function parseSession(mode: Mode, reps: number, stdout: string, stderr: string, status: number | null): Session {
  if (status !== 0 && status !== 1) throw new Error(`latency-compare: the session exited with ${String(status)}`);
  const samples: Sample[] = [];
  const seen = new Set<string>();
  for (const line of stderr.split('\n')) {
    const match = RUN_LINE.exec(line);
    if (match === null) continue;
    const [, rep, conc, variant, p50, p99] = match;
    const sample: Sample = { rep: Number(rep), conc: Number(conc), variant: variant!, p50: Number(p50), p99: Number(p99) };
    assertFiniteSample([sample.p50, sample.p99], `${variant} N=${conc} rep ${rep}`);
    if (!VARIANTS[mode].includes(sample.variant) || !CONCURRENCIES.includes(sample.conc) || sample.rep >= reps) {
      throw new Error(`latency-compare: unexpected run in the session: ${line}`);
    }
    const key = `${sample.variant} N=${sample.conc} rep ${sample.rep}`;
    if (seen.has(key)) throw new Error(`latency-compare: two runs of ${key}`);
    seen.add(key);
    samples.push(sample);
  }
  const expected = VARIANTS[mode].length * CONCURRENCIES.length * reps;
  if (samples.length !== expected) {
    throw new Error(`latency-compare: the session has ${samples.length} runs, expected ${expected}`);
  }

  const report = finalReport(stdout);
  if (report.mode !== mode || report.exitCode !== undefined && report.exitCode !== status) {
    throw new Error(`latency-compare: the final report is not this ${mode} session's (exit status ${String(status)})`);
  }
  const exceeded: string[] = [];
  const unbounded: string[] = [];
  let fails = 0;
  for (const [name, cells] of Object.entries(report)) {
    if (!/_minus_B1$/.test(name) || !isRecord(cells)) continue;
    for (const [conc, cell] of Object.entries(cells)) {
      if (!isRecord(cell) || cell.verdict !== 'FAIL') continue;
      fails++;
      const bounded = cell.ci95 !== 'unbounded at this n';
      const past = Number(cell.hodgesLehmannMs) > Number(cell.limitMs);
      (bounded || past ? exceeded : unbounded).push(`${name} ${conc}`);
    }
  }
  if (status === 1 && fails === 0) throw new Error('latency-compare: the session exited with 1 and reports no FAIL cell');
  return { samples, ceiling: { exceeded, unbounded } };
}

/** One round: one session of each tree. */
export interface Round {
  readonly base: readonly Sample[];
  readonly head: readonly Sample[];
}

export interface Difference {
  readonly n: number;
  readonly estimate: number;
  readonly lower: number | null;
  readonly upper: number | null;
}

export interface CellResult extends Difference {
  readonly variant: string;
  readonly conc: number;
  readonly percentile: Percentile;
  readonly baseMedianOverhead: number;
  readonly headMedianOverhead: number;
  readonly baseMedianRaw: number;
  readonly headMedianRaw: number;
  readonly marginMs: number;
  readonly verdict: Verdict;
  readonly note: string | null;
}

export interface BareResult extends Difference {
  readonly conc: number;
  readonly percentile: Percentile;
  readonly baseMedian: number;
  readonly headMedian: number;
}

function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error('latency-compare: median of no data');
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function difference(d: readonly number[]): Difference {
  const ci = wilcoxonCI(d, ALPHA);
  return { n: d.length, estimate: hodgesLehmann(d), lower: ci.lower, upper: ci.upper };
}

/** The pre-registered rule of the file header. */
export function verdictOf(diff: Difference, marginMs: number): { verdict: Verdict; note: string | null } {
  const { lower, upper, estimate } = diff;
  if (lower === null || upper === null) return { verdict: 'INCONCLUSIVE', note: `the CI is unbounded at n=${diff.n}` };
  if (lower > 0 && estimate >= marginMs) return { verdict: 'SLOWER', note: null };
  if (upper <= marginMs) return { verdict: 'NO CLEAR SLOWDOWN', note: lower > 0 ? 'small slowdown within the margin' : null };
  return { verdict: 'INCONCLUSIVE', note: null };
}

function valueOf(samples: readonly Sample[], variant: string, conc: number, rep: number, percentile: Percentile): number {
  const found = samples.filter((s) => s.variant === variant && s.conc === conc && s.rep === rep);
  if (found.length !== 1) {
    throw new Error(`latency-compare: ${found.length} runs of ${variant} N=${conc} rep ${rep}, expected 1`);
  }
  return found[0]![percentile];
}

/** Every cell's result and the bare differences, over all rounds; throws on any missing run. */
export function compareRounds(mode: Mode, reps: number, rounds: readonly Round[]): { cells: CellResult[]; bare: BareResult[] } {
  if (rounds.length === 0 || reps < 1) throw new Error('latency-compare: no rounds');
  const [bareName, ...gates] = VARIANTS[mode];
  const series = (side: 'base' | 'head', variant: string, conc: number, percentile: Percentile): number[] =>
    rounds.flatMap((round) => Array.from({ length: reps }, (_, rep) => valueOf(round[side], variant, conc, rep, percentile)));
  const minus = (a: readonly number[], b: readonly number[]): number[] => a.map((x, i) => x - b[i]!);
  const cells: CellResult[] = [];
  const bare: BareResult[] = [];
  for (const conc of CONCURRENCIES) {
    for (const percentile of PERCENTILES) {
      const baseBare = series('base', bareName!, conc, percentile);
      const headBare = series('head', bareName!, conc, percentile);
      bare.push({ conc, percentile, baseMedian: median(baseBare), headMedian: median(headBare), ...difference(minus(headBare, baseBare)) });
      for (const variant of gates) {
        const baseRaw = series('base', variant, conc, percentile);
        const headRaw = series('head', variant, conc, percentile);
        const baseOverhead = minus(baseRaw, baseBare);
        const headOverhead = minus(headRaw, headBare);
        const diff = difference(minus(headOverhead, baseOverhead));
        const marginMs = Math.max(MARGIN_FLOOR_MS, MARGIN_FRACTION * median(baseOverhead));
        cells.push({
          variant,
          conc,
          percentile,
          baseMedianOverhead: median(baseOverhead),
          headMedianOverhead: median(headOverhead),
          baseMedianRaw: median(baseRaw),
          headMedianRaw: median(headRaw),
          marginMs,
          ...diff,
          ...verdictOf(diff, marginMs),
        });
      }
    }
  }
  return { cells, bare };
}

const ms = (x: number | null): string => (x === null ? 'unbounded' : x.toFixed(3));
const interval = (d: Difference): string => `${ms(d.estimate)} [${ms(d.lower)}, ${ms(d.upper)}]`;

/** The markdown summary: the verdict per cell, the bare difference and the raw values. */
export function summaryMarkdown(title: string, facts: readonly string[], cells: readonly CellResult[], bare: readonly BareResult[]): string {
  const count = (v: Verdict): number => cells.filter((c) => c.verdict === v).length;
  return [
    `## ${title}`,
    '',
    `SLOWER: ${count('SLOWER')}, INCONCLUSIVE: ${count('INCONCLUSIVE')}, NO CLEAR SLOWDOWN: ${count('NO CLEAR SLOWDOWN')} (of ${cells.length} cells). ` +
      'INCONCLUSIVE is not a pass. All values are ms.',
    '',
    '| Variant | N | Percentile | Base overhead (median) | Head overhead (median) | Head − base overhead, HL [95% CI] | Margin | Verdict |',
    '|---|---|---|---|---|---|---|---|',
    ...cells.map(
      (c) =>
        `| ${c.variant} | ${c.conc} | ${c.percentile} | ${ms(c.baseMedianOverhead)} | ${ms(c.headMedianOverhead)} | ${interval(c)} | ${ms(c.marginMs)} | ` +
        `${c.verdict}${c.note === null ? '' : ` (${c.note})`} |`,
    ),
    '',
    'Bare SDK (B1′), head − base: the SDK\'s own change between the trees.',
    '',
    '| N | Percentile | Base (median) | Head (median) | Head − base, HL [95% CI] |',
    '|---|---|---|---|---|',
    ...bare.map((b) => `| ${b.conc} | ${b.percentile} | ${ms(b.baseMedian)} | ${ms(b.headMedian)} | ${interval(b)} |`),
    '',
    'Gate raw values (median).',
    '',
    '| Variant | N | Percentile | Base | Head |',
    '|---|---|---|---|---|',
    ...cells.map((c) => `| ${c.variant} | ${c.conc} | ${c.percentile} | ${ms(c.baseMedianRaw)} | ${ms(c.headMedianRaw)} |`),
    '',
    ...facts.map((f) => `- ${f}`),
    '',
  ].join('\n');
}
